// Devnet-only tooling (GPL-3.0-or-later). Test fixtures: throwaway regtest/mainnet-format addresses and keys.
import { decodeAddress, encodeAddress } from '@xmrdex/xmr-utils';

/** A real mainnet-format address from the xmr-utils test vectors (throwaway wallet). */
export const MAIN_ADDRESS =
  '46jKXGyii5ULt3UNar8rd2QEy7wJhJZNF8Adxsap1vd7gSCsdZmURz673Agc5DY17jhNYg8y6vZ7WdbykJn91CGjBYdsDj2';
export const VAULT_SPEND_PUB = '0x86c48f7b665c8f76dae2df538047958af2a21db70716982ad7faf80054f432eb';
export const VAULT_VIEW_PRIV = '0xaab25bbb0343bfdfeafb2caa7ced1aa884f8fe75e7a1f604f33028626eccf30c';

export function testnetAddress(): string {
  const d = decodeAddress(MAIN_ADDRESS);
  return encodeAddress({ network: 'testnet', type: 'standard', spendPub: d.spendPub, viewPub: d.viewPub });
}
