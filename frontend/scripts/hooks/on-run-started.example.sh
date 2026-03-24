#!/usr/bin/env bash
set -euo pipefail

run_id="${INSPECT_RUN_ID:-}"
worktree_path="${INSPECT_WORKTREE_PATH:-}"
tmux_mode="${INSPECT_TMUX_MODE:-prefer}"
output_path="${INSPECT_HOOK_OUTPUT_PATH:-}"

if [[ -z "$run_id" || -z "$worktree_path" ]]; then
  echo '{"ok":false,"error":"INSPECT_RUN_ID and INSPECT_WORKTREE_PATH are required."}'
  exit 1
fi

session_name="inspect-${run_id}"
tmux_agent_command='claude --worktree --tmux'
direct_agent_command='claude --worktree'

emit_json() {
  local payload="$1"
  if [[ -n "$output_path" ]]; then
    printf '%s\n' "$payload" >"$output_path"
  fi
  printf '%s\n' "$payload"
}

if command -v tmux >/dev/null 2>&1 && [[ "$tmux_mode" != "off" ]]; then
  tmux kill-session -t "$session_name" >/dev/null 2>&1 || true
  tmux new-session -d -s "$session_name" "cd \"$worktree_path\" && $tmux_agent_command"
  emit_json "{\"ok\":true,\"worktree_path\":\"$worktree_path\",\"session_backend\":\"tmux\",\"session_id\":\"$session_name\",\"session_status\":\"active\",\"metadata\":{\"command\":\"$tmux_agent_command\"}}"
  exit 0
fi

if [[ "$tmux_mode" == "require" ]]; then
  emit_json '{"ok":false,"error":"tmux is required but not available."}'
  exit 1
fi

log_path="/tmp/inspect-direct-${run_id}.log"
(
  cd "$worktree_path"
  sh -lc "$direct_agent_command"
) >"$log_path" 2>&1 &
pid=$!

emit_json "{\"ok\":true,\"worktree_path\":\"$worktree_path\",\"session_backend\":\"direct\",\"session_id\":\"direct-$pid\",\"session_status\":\"active\",\"metadata\":{\"pid\":$pid,\"log_path\":\"$log_path\",\"command\":\"$direct_agent_command\"}}"
