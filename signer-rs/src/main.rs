// SPDX-License-Identifier: GPL-3.0-or-later
//! The `oxmr-signer` binary (port of `signer/src/cli.ts`): arguments and environment in, exit code out.

fn main() {
  let args: Vec<String> = std::env::args_os()
    .skip(1)
    .map(|a| a.to_string_lossy().into_owned())
    .collect();
  let env: oxmr_signer::config::Env = std::env::vars_os()
    .map(|(name, value)| {
      (
        name.to_string_lossy().into_owned(),
        value.to_string_lossy().into_owned(),
      )
    })
    .collect();
  std::process::exit(oxmr_signer::cli::main::main(&args, &env));
}
