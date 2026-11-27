// SPDX-License-Identifier: GPL-3.0-or-later
//! Port of `signer/test/unit/eip712.test.ts`.
//! SG-06: every digest and signature of contracts/bridge/test/vectors/eip712.json (bridge v2) is reproduced.
//! The vector file is a copy of `signer/test/vectors/eip712.json` (itself the file of the bridge project).

use crate::evm::eip712::{
  digest_of, domain_separator, limits_hash, recover_signer, request_hash, requests_hash, sign_message, signers_hash,
  to_bytes32, type_string, WithdrawalRequest,
};
use crate::evm::{sort_signatures, Admin, BridgeDomain, BridgeMessage, Limits, SignerSignature};
use crate::u256::U256;
use crate::util::parse_json;
use serde_json::Value;

fn vectors() -> Value {
  parse_json(include_str!("vectors/eip712.json")).unwrap()
}

fn domain(v: &Value) -> BridgeDomain {
  BridgeDomain {
    chain_id: v["domain"]["chainId"].as_u64().unwrap(),
    verifying_contract: text(&v["domain"]["verifyingContract"]),
  }
}

fn text(v: &Value) -> String {
  v.as_str().unwrap().to_string()
}
fn big(v: &Value) -> U256 {
  U256::from_dec_str(v.as_str().unwrap()).unwrap()
}
fn num(v: &Value) -> u64 {
  v.as_str().unwrap().parse().unwrap()
}

fn to_message(v: &Value) -> BridgeMessage {
  let m = &v["message"];
  let admin = || Admin {
    nonce: big(&m["nonce"]),
    deadline: num(&m["deadline"]),
    epoch: num(&m["epoch"]),
  };
  match v["primaryType"].as_str().unwrap() {
    "Mint" => BridgeMessage::Mint {
      out_pub_key: text(&m["outPubKey"]),
      txid: text(&m["txid"]),
      route_index: u32::try_from(num(&m["routeIndex"])).unwrap(),
      recipient: text(&m["recipient"]),
      amount: big(&m["amount"]),
      attempt: u32::try_from(num(&m["attempt"])).unwrap(),
      epoch: num(&m["epoch"]),
    },
    "WithdrawalsPaid" => BridgeMessage::WithdrawalsPaid {
      requests_hash: text(&m["requestsHash"]),
      xmr_txid: text(&m["xmrTxid"]),
      epoch: num(&m["epoch"]),
    },
    "Refund" => BridgeMessage::Refund {
      id: big(&m["id"]),
      request_hash: text(&m["requestHash"]),
      epoch: num(&m["epoch"]),
    },
    "RotateSigners" => BridgeMessage::RotateSigners {
      signers_hash: text(&m["signersHash"]),
      threshold: u8::try_from(num(&m["threshold"])).unwrap(),
      admin: admin(),
    },
    "RecoveryRotation" => BridgeMessage::RecoveryRotation {
      signers_hash: text(&m["signersHash"]),
      threshold: u8::try_from(num(&m["threshold"])).unwrap(),
      admin: admin(),
    },
    "SetVaultKeys" => BridgeMessage::SetVaultKeys {
      spend_pub: text(&m["spendPub"]),
      view_priv: text(&m["viewPriv"]),
      admin: admin(),
    },
    "SetLimits" => BridgeMessage::SetLimits {
      limits_hash: text(&m["limitsHash"]),
      admin: admin(),
    },
    "Unpause" => BridgeMessage::Unpause {
      pause_count: num(&m["pauseCount"]),
      admin: admin(),
    },
    "CancelRecovery" => BridgeMessage::CancelRecovery {
      id: big(&m["id"]),
      admin: admin(),
    },
    other => panic!("unknown type {other}"),
  }
}

fn find(v: &Value, primary_type: &str) -> Value {
  v["messages"]
    .as_array()
    .unwrap()
    .iter()
    .find(|m| m["primaryType"] == primary_type)
    .unwrap()
    .clone()
}

fn hash_of(r: &Value) -> String {
  request_hash(&WithdrawalRequest {
    requester: text(&r["requester"]),
    amount: big(&r["amount"]),
    xmr_address: text(&r["xmrAddress"]),
    requested_at: num(&r["requestedAt"]),
  })
}

// "the copy in test/vectors is the file of the bridge project and holds 9 messages with 27 signatures".
// The cargo container sees only this crate, so the comparison with the file of the bridge project is
// left to the TypeScript test; every vector of the copy is verified by the tests below.
#[test]
fn the_copy_holds_9_messages_with_27_signatures() {
  let v = vectors();
  let types: Vec<&str> = v["messages"]
    .as_array()
    .unwrap()
    .iter()
    .map(|m| m["primaryType"].as_str().unwrap())
    .collect();
  assert_eq!(
    types,
    [
      "Mint",
      "WithdrawalsPaid",
      "Refund",
      "RotateSigners",
      "SetVaultKeys",
      "SetLimits",
      "Unpause",
      "RecoveryRotation",
      "CancelRecovery"
    ]
  );
  let signatures: usize = v["messages"]
    .as_array()
    .unwrap()
    .iter()
    .map(|m| m["signatures"].as_array().unwrap().len())
    .sum();
  assert_eq!(signatures, 27);
  // Not in the TypeScript test: the type strings and the domain separator of the file.
  for m in v["messages"].as_array().unwrap() {
    assert_eq!(
      type_string(m["primaryType"].as_str().unwrap()).unwrap(),
      m["typeString"].as_str().unwrap()
    );
  }
  assert_eq!(
    crate::eth::hex0x(&domain_separator(&domain(&v)).unwrap()),
    v["domainSeparator"].as_str().unwrap()
  );
}

// "%s: digest, three signatures, recovery, submission order", once per message type.
fn digest_three_signatures_recovery_submission_order(primary_type: &str) {
  let vectors = vectors();
  let d = domain(&vectors);
  let v = find(&vectors, primary_type);
  let message = to_message(&v);
  assert_eq!(digest_of(&d, &message), v["digest"].as_str().unwrap());
  let signatures = v["signatures"].as_array().unwrap();
  assert_eq!(signatures.len(), 3);
  for s in signatures {
    let key = vectors["signers"]
      .as_array()
      .unwrap()
      .iter()
      .find(|k| k["address"] == s["signer"])
      .unwrap()["privateKey"]
      .as_str()
      .unwrap();
    let signature = s["signature"].as_str().unwrap();
    assert_eq!(sign_message(key, &d, &message).unwrap(), signature);
    assert_eq!(
      recover_signer(&d, &message, signature).unwrap(),
      s["signer"].as_str().unwrap()
    );
    // /^0x[0-9a-f]{128}(1b|1c)$/
    let bare = signature.strip_prefix("0x").unwrap();
    assert_eq!(bare.len(), 130);
    assert!(bare.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)));
    assert!(bare.ends_with("1b") || bare.ends_with("1c"));
  }
  let entries: Vec<SignerSignature> = signatures
    .iter()
    .map(|s| SignerSignature {
      signer: text(&s["signer"]),
      signature: text(&s["signature"]),
    })
    .collect();
  let expected: Vec<String> = vectors["signersAscending"]
    .as_array()
    .unwrap()
    .iter()
    .map(|a| text(&signatures.iter().find(|s| s["signer"] == *a).unwrap()["signature"]))
    .collect();
  assert_eq!(sort_signatures(&entries), expected);
}

#[test]
fn mint_digest_three_signatures_recovery_submission_order() {
  digest_three_signatures_recovery_submission_order("Mint");
}
#[test]
fn withdrawals_paid_digest_three_signatures_recovery_submission_order() {
  digest_three_signatures_recovery_submission_order("WithdrawalsPaid");
}
#[test]
fn refund_digest_three_signatures_recovery_submission_order() {
  digest_three_signatures_recovery_submission_order("Refund");
}
#[test]
fn rotate_signers_digest_three_signatures_recovery_submission_order() {
  digest_three_signatures_recovery_submission_order("RotateSigners");
}
#[test]
fn set_vault_keys_digest_three_signatures_recovery_submission_order() {
  digest_three_signatures_recovery_submission_order("SetVaultKeys");
}
#[test]
fn set_limits_digest_three_signatures_recovery_submission_order() {
  digest_three_signatures_recovery_submission_order("SetLimits");
}
#[test]
fn unpause_digest_three_signatures_recovery_submission_order() {
  digest_three_signatures_recovery_submission_order("Unpause");
}
#[test]
fn recovery_rotation_digest_three_signatures_recovery_submission_order() {
  digest_three_signatures_recovery_submission_order("RecoveryRotation");
}
#[test]
fn cancel_recovery_digest_three_signatures_recovery_submission_order() {
  digest_three_signatures_recovery_submission_order("CancelRecovery");
}

#[test]
fn request_hash_requests_hash_signers_hash_and_limits_hash_equal_the_values_in_the_messages() {
  let v = vectors();
  let refund = find(&v, "Refund");
  assert_eq!(
    hash_of(&refund["inputs"]["request"]),
    refund["message"]["requestHash"].as_str().unwrap()
  );
  let paid = find(&v, "WithdrawalsPaid");
  let requests = paid["inputs"]["requests"].as_array().unwrap();
  for r in requests {
    assert_eq!(hash_of(r), r["requestHash"].as_str().unwrap());
  }
  let items: Vec<(U256, String)> = requests.iter().map(|r| (big(&r["id"]), hash_of(r))).collect();
  assert_eq!(requests_hash(&items), paid["message"]["requestsHash"].as_str().unwrap());
  for primary_type in ["RotateSigners", "RecoveryRotation"] {
    let m = find(&v, primary_type);
    let signers: Vec<String> = m["inputs"]["newSigners"].as_array().unwrap().iter().map(text).collect();
    assert_eq!(signers_hash(&signers), m["message"]["signersHash"].as_str().unwrap());
  }
  let set_limits = find(&v, "SetLimits");
  let l = &set_limits["inputs"]["limits"];
  let limits = Limits {
    supply_cap: big(&l["supplyCap"]),
    mint_window_cap: big(&l["mintWindowCap"]),
    mint_window: num(&l["mintWindow"]),
    instant_mint_max: big(&l["instantMintMax"]),
    large_mint_delay: num(&l["largeMintDelay"]),
    min_deposit: big(&l["minDeposit"]),
    min_withdrawal: big(&l["minWithdrawal"]),
  };
  assert_eq!(
    limits_hash(&limits),
    set_limits["message"]["limitsHash"].as_str().unwrap()
  );
}

#[test]
fn a_signature_for_another_epoch_attempt_recipient_or_chain_recovers_to_somebody_else() {
  let vectors = vectors();
  let d = domain(&vectors);
  let v = find(&vectors, "Mint");
  let message = to_message(&v);
  let first = &v["signatures"][0];
  let signer = first["signer"].as_str().unwrap();
  let signature = first["signature"].as_str().unwrap();
  let BridgeMessage::Mint {
    out_pub_key,
    txid,
    route_index,
    recipient,
    amount,
    attempt,
    epoch,
  } = message.clone()
  else {
    panic!("not a Mint")
  };
  let mint = |recipient: &str, amount: U256, attempt: u32, epoch: u64| BridgeMessage::Mint {
    out_pub_key: out_pub_key.clone(),
    txid: txid.clone(),
    route_index,
    recipient: recipient.to_string(),
    amount,
    attempt,
    epoch,
  };
  let changed = [
    mint(&recipient, amount, attempt, epoch + 1),
    mint(&recipient, amount, attempt + 1, epoch),
    mint(signer, amount, attempt, epoch),
    mint(&recipient, amount.checked_add(&U256::ONE).unwrap(), attempt, epoch),
  ];
  for other in &changed {
    assert_ne!(recover_signer(&d, other, signature).unwrap(), signer);
  }
  assert_ne!(
    recover_signer(
      &BridgeDomain {
        chain_id: 1,
        ..d.clone()
      },
      &message,
      signature
    )
    .unwrap(),
    signer
  );
  assert_eq!(
    recover_signer(&d, &mint(&recipient, amount, attempt, epoch), signature).unwrap(),
    signer
  );
}

#[test]
fn monero_hex_is_used_as_is_for_bytes32() {
  assert_eq!(to_bytes32(&"AB".repeat(32)).unwrap(), format!("0x{}", "ab".repeat(32)));
  assert!(to_bytes32("abcd").is_err());
}

// Not in the TypeScript test: where the TypeScript functions throw, these fail or give the empty string.
#[test]
fn malformed_fields_are_refused() {
  let vectors = vectors();
  let d = domain(&vectors);
  let v = find(&vectors, "Mint");
  let message = to_message(&v);
  let key = vectors["signers"][0]["privateKey"].as_str().unwrap();
  let signature = v["signatures"][0]["signature"].as_str().unwrap();
  let BridgeMessage::Mint {
    out_pub_key,
    txid,
    route_index,
    recipient,
    amount,
    attempt,
    epoch,
  } = message.clone()
  else {
    panic!("not a Mint")
  };
  let mint = |txid: &str, recipient: &str| BridgeMessage::Mint {
    out_pub_key: out_pub_key.clone(),
    txid: txid.to_string(),
    route_index,
    recipient: recipient.to_string(),
    amount,
    attempt,
    epoch,
  };
  // A recipient in mixed case with a wrong checksum (viem: InvalidAddressError).
  let flipped: String = recipient
    .char_indices()
    .map(|(i, c)| {
      if i < 2 {
        c
      } else if c.is_ascii_uppercase() {
        c.to_ascii_lowercase()
      } else {
        c.to_ascii_uppercase()
      }
    })
    .collect();
  let bad_recipient = mint(&txid, &flipped);
  assert_eq!(digest_of(&d, &bad_recipient), "");
  assert!(sign_message(key, &d, &bad_recipient).is_err());
  assert!(recover_signer(&d, &bad_recipient, signature).is_err());
  // The same address in lower case is the same message.
  assert_eq!(
    digest_of(&d, &mint(&txid, &recipient.to_lowercase())),
    v["digest"].as_str().unwrap()
  );
  // A txid that is not 32 bytes.
  let short = mint("0x1234", &recipient);
  assert_eq!(digest_of(&d, &short), "");
  assert!(sign_message(key, &d, &short).is_err());
  assert_eq!(signers_hash(&["0x1234".to_string()]), "");
  assert_eq!(requests_hash(&[(U256::ONE, "0x12".to_string())]), "");
  assert_eq!(
    requests_hash(&[]),
    "0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470"
  );
  // Signatures: v as 0/1 and v with leading zeros (viem accepts both), and malformed ones.
  let signer = v["signatures"][0]["signer"].as_str().unwrap();
  let (rs, v_hex) = signature.split_at(130);
  let parity = u8::from_str_radix(v_hex, 16).unwrap() - 27;
  assert_eq!(
    recover_signer(&d, &message, &format!("{rs}{parity:02x}")).unwrap(),
    signer
  );
  assert_eq!(recover_signer(&d, &message, &format!("{rs}00{v_hex}")).unwrap(), signer);
  assert!(recover_signer(&d, &message, rs).is_err());
  assert!(recover_signer(&d, &message, &format!("{rs}1d")).is_err());
  assert!(recover_signer(&d, &message, &signature[2..]).is_err());
  assert!(recover_signer(&d, &message, "0x1234").is_err());
}
