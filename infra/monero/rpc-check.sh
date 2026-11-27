#!/bin/bash
# Container healthcheck helper for monerod and monero-wallet-rpc.
#
#   rpc-check <port> [method] [expected-text]
#
# Calls JSON-RPC <method> (default: get_version) on 127.0.0.1:<port> and exits 0
# when the reply contains <expected-text> (default: "result"). It uses bash's
# /dev/tcp, so the image needs no curl. It sends no credentials: for a server
# started with --rpc-login use a different check.
set -u

port="${1:?usage: rpc-check <port> [method] [expected-text]}"
method="${2:-get_version}"
expected="${3:-\"result\"}"
body="{\"jsonrpc\":\"2.0\",\"id\":\"0\",\"method\":\"${method}\"}"

exec 3<>"/dev/tcp/127.0.0.1/${port}" || exit 1
printf 'POST /json_rpc HTTP/1.0\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: %d\r\nConnection: close\r\n\r\n%s' \
  "${#body}" "${body}" >&3
reply="$(timeout 5 cat <&3)"
exec 3<&- 3>&-

case "${reply}" in
  *"${expected}"*) exit 0 ;;
  *) echo "rpc-check: ${method} on port ${port} did not return ${expected}" >&2; exit 1 ;;
esac
