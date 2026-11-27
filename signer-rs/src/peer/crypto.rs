// SPDX-License-Identifier: GPL-3.0-or-later
//! Envelope of the peer protocol. A port of `signer/src/peer/crypto.ts`. Every request is
//! - signed with the sender's signer key (EIP-191 over method, path, sender, receiver, timestamp,
//!   nonce and the hash of the sealed body), and
//! - sealed for the receiver: ECDH on secp256k1 between the two signer keys, HKDF-SHA256, then
//!   XChaCha20-Poly1305 with a random 24-byte nonce.
//!
//! Multisig blobs and transaction sets are otherwise protected only by the vault's view key, which is
//! public in this system. The response is sealed with the same pairwise key and bound to the request.
//!
//! The wire format is exactly the one of the TypeScript signer: both run in the same signer set.

use crate::error::{Error, Result};
use crate::eth;
use crate::util::{self, js_num, JsNum};
use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{Key, XChaCha20Poly1305, XNonce};
use hkdf::Hkdf;
use rand_core::{OsRng, RngCore};
use serde_json::{json, Value};
use sha2::Sha256;

/// Requests older or newer than this are rejected.
pub const PEER_WINDOW_MS: i64 = 60_000;
const PROTOCOL: &str = "xmrdex-peer v1";

/// Which way a sealed body travels: a request (`req`) or its answer (`res`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Direction {
  Req,
  Res,
}

impl Direction {
  pub fn as_str(self) -> &'static str {
    match self {
      Direction::Req => "req",
      Direction::Res => "res",
    }
  }
}

/// The routing part of an envelope (`Pick<Envelope, 'from' | 'to' | 'ts' | 'nonce'>`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Routing {
  pub from: String,
  pub to: String,
  /// Sender's clock, milliseconds.
  pub ts: i64,
  /// 16 random bytes, hex. Accepted once per sender.
  pub nonce: String,
}

/// The envelope on the wire. Its version field `v` is always 1.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Envelope {
  pub from: String,
  pub to: String,
  /// Sender's clock, milliseconds.
  pub ts: i64,
  /// 16 random bytes, hex. Accepted once per sender.
  pub nonce: String,
  /// hex(nonce24 || ciphertext || tag)
  pub r#box: String,
  pub sig: String,
}

/// `/^0x[0-9a-fA-F]{n}$/`
fn is_0x_hex_of(text: &str, digits: usize) -> bool {
  match text.strip_prefix("0x") {
    Some(bare) => bare.len() == digits && bare.bytes().all(|b| b.is_ascii_hexdigit()),
    None => false,
  }
}

fn is_lower_hex(text: &str) -> bool {
  text.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

impl Envelope {
  pub fn routing(&self) -> Routing {
    Routing {
      from: self.from.clone(),
      to: self.to.clone(),
      ts: self.ts,
      nonce: self.nonce.clone(),
    }
  }

  /// The JSON value with the keys in the order of the TypeScript object `{ v: 1, ...routing, box, sig }`.
  pub fn to_value(&self) -> Value {
    json!({ "v": 1, "from": self.from, "to": self.to, "ts": self.ts, "nonce": self.nonce, "box": self.r#box, "sig": self.sig })
  }

  /// The text on the wire (`JSON.stringify(envelope)`).
  pub fn to_json(&self) -> String {
    util::to_json(&self.to_value())
  }

  /// The strict check of the server (`PeerServer.isEnvelope`): `None` unless `v` is a well-formed
  /// envelope. Fields that are not part of the envelope are ignored.
  pub fn from_value(v: &Value) -> Option<Envelope> {
    let o = v.as_object()?;
    // `e.v === 1`: any spelling of the number one (`1`, `1.0`, `1e0`).
    match o.get("v")? {
      Value::Number(n) if js_num(n) == JsNum::Safe(1) => {}
      _ => return None,
    }
    let from = o.get("from")?.as_str()?;
    if !is_0x_hex_of(from, 40) {
      return None;
    }
    let to = o.get("to")?.as_str()?;
    if !is_0x_hex_of(to, 40) {
      return None;
    }
    // `typeof e.ts === 'number' && Number.isSafeInteger(e.ts)`: negative values pass.
    let ts = match o.get("ts")? {
      Value::Number(n) => match js_num(n) {
        JsNum::Safe(i) => i,
        _ => return None,
      },
      _ => return None,
    };
    let nonce = o.get("nonce")?.as_str()?;
    if nonce.len() != 32 || !is_lower_hex(nonce) {
      return None;
    }
    let sealed = o.get("box")?.as_str()?;
    let sig = o.get("sig")?.as_str()?;
    if !is_0x_hex_of(sig, 130) {
      return None;
    }
    Some(Envelope {
      from: from.to_string(),
      to: to.to_string(),
      ts,
      nonce: nonce.to_string(),
      r#box: sealed.to_string(),
      sig: sig.to_string(),
    })
  }

  /// `JSON.parse` and then the strict check. `None` for anything that is not a well-formed envelope.
  pub fn parse(text: &str) -> Option<Envelope> {
    Envelope::from_value(&serde_json::from_str::<Value>(text).ok()?)
  }
}

/// The key two signers share: ECDH on secp256k1, the x coordinate through HKDF-SHA256.
/// `my_key`: private key hex; `peer_public_key`: SEC1 public key hex (uncompressed `0x04...`).
pub fn pair_key(my_key: &str, peer_public_key: &str) -> Result<[u8; 32]> {
  let secret = k256::SecretKey::from_slice(&eth::unhex(my_key)?).map_err(|_| Error::other("invalid private key"))?;
  let public =
    k256::PublicKey::from_sec1_bytes(&eth::unhex(peer_public_key)?).map_err(|_| Error::other("invalid public key"))?;
  let shared = k256::ecdh::diffie_hellman(secret.to_nonzero_scalar(), public.as_affine());
  let mut key = [0u8; 32];
  Hkdf::<Sha256>::new(Some(PROTOCOL.as_bytes()), shared.raw_secret_bytes().as_slice())
    .expand(b"aead key", &mut key)
    .map_err(|_| Error::other("key derivation failed"))?;
  Ok(key)
}

fn aad(direction: Direction, path: &str, r: &Routing) -> Vec<u8> {
  [
    PROTOCOL,
    direction.as_str(),
    path,
    &r.from.to_lowercase(),
    &r.to.to_lowercase(),
    &r.ts.to_string(),
    &r.nonce,
  ]
  .join("|")
  .into_bytes()
}

/// `seal` with the 24-byte nonce given by the caller. Only `seal` and the golden-vector tests use it: a
/// nonce must never be used twice with the same key.
pub(crate) fn seal_with_nonce(
  key: &[u8; 32],
  direction: Direction,
  path: &str,
  r: &Routing,
  plaintext: &str,
  nonce: &[u8; 24],
) -> Result<String> {
  let aad = aad(direction, path, r);
  let ct = XChaCha20Poly1305::new(&Key::from(*key))
    .encrypt(
      &XNonce::from(*nonce),
      Payload {
        msg: plaintext.as_bytes(),
        aad: &aad,
      },
    )
    .map_err(|_| Error::other("sealing failed"))?;
  let mut out = hex::encode(nonce);
  out.push_str(&hex::encode(ct));
  Ok(out)
}

/// Seals `plaintext` for exactly this request: hex(nonce24 || ciphertext || tag).
pub fn seal(key: &[u8; 32], direction: Direction, path: &str, r: &Routing, plaintext: &str) -> Result<String> {
  let mut nonce = [0u8; 24];
  OsRng
    .try_fill_bytes(&mut nonce)
    .map_err(|e| Error::other(format!("no randomness: {e}")))?;
  seal_with_nonce(key, direction, path, r, plaintext, &nonce)
}

/// Fails when the box was not made with this key for exactly this request.
pub fn open(key: &[u8; 32], direction: Direction, path: &str, r: &Routing, box_hex: &str) -> Result<String> {
  // /^([0-9a-f]{2}){41,}$/
  if box_hex.len() < 82 || !box_hex.len().is_multiple_of(2) || !is_lower_hex(box_hex) {
    return Err(Error::other("malformed box"));
  }
  let bytes = hex::decode(box_hex).map_err(|_| Error::other("malformed box"))?;
  let (nonce, ct) = bytes
    .split_first_chunk::<24>()
    .ok_or_else(|| Error::other("malformed box"))?;
  let aad = aad(direction, path, r);
  let pt = XChaCha20Poly1305::new(&Key::from(*key))
    .decrypt(&XNonce::from(*nonce), Payload { msg: ct, aad: &aad })
    .map_err(|_| Error::other("invalid tag"))?;
  let text = String::from_utf8(pt).map_err(|_| Error::other("The encoded data was not valid for encoding utf-8"))?;
  // `TextDecoder` drops one byte order mark at the start.
  Ok(match text.strip_prefix('\u{feff}') {
    Some(rest) => rest.to_string(),
    None => text,
  })
}

/// The text the sender signs (EIP-191). `box_hex` is the sealed body of the envelope.
pub fn signing_text(path: &str, r: &Routing, box_hex: &str) -> String {
  [
    PROTOCOL.to_string(),
    format!("POST {path}"),
    format!("from:{}", r.from.to_lowercase()),
    format!("to:{}", r.to.to_lowercase()),
    format!("ts:{}", r.ts),
    format!("nonce:{}", r.nonce),
    format!("body:{}", util::sha256_hex(box_hex.as_bytes())),
  ]
  .join("\n")
}

/// Builds the signed and sealed envelope of one request. Also returns the pairwise key, which opens the answer.
pub fn make_envelope(
  key: &str,
  from: &str,
  to: &str,
  peer_public_key: &str,
  path: &str,
  plaintext: &str,
  now: i64,
) -> Result<(Envelope, [u8; 32])> {
  let mut nonce = [0u8; 16];
  OsRng
    .try_fill_bytes(&mut nonce)
    .map_err(|e| Error::other(format!("no randomness: {e}")))?;
  let routing = Routing {
    from: from.to_string(),
    to: to.to_string(),
    ts: now,
    nonce: hex::encode(nonce),
  };
  let k = pair_key(key, peer_public_key)?;
  let sealed = seal(&k, Direction::Req, path, &routing, plaintext)?;
  let sig = eth::sign_message(key, &signing_text(path, &routing, &sealed))?;
  Ok((
    Envelope {
      from: routing.from,
      to: routing.to,
      ts: routing.ts,
      nonce: routing.nonce,
      r#box: sealed,
      sig,
    },
    k,
  ))
}

/// Returns the sender's public key when the signature is by `envelope.from`, else `None`.
pub fn verify_envelope(path: &str, e: &Envelope) -> Option<String> {
  let hash = eth::hash_message(&signing_text(path, &e.routing(), &e.r#box));
  let public_key = eth::recover_public_key(&hash, &e.sig).ok()?;
  let address = eth::address_of_public_key(&public_key).ok()?;
  (address.to_lowercase() == e.from.to_lowercase()).then_some(public_key)
}

/// Uncompressed public key (`0x04` + 64 bytes) of a private key.
pub fn public_key_of(key: &str) -> Result<String> {
  eth::public_key_of(key)
}

/// Address (EIP-55 checksum form) of an uncompressed public key.
pub fn address_of_public_key(public_key: &str) -> Result<String> {
  eth::address_of_public_key(public_key)
}
