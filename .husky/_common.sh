# Shared helper functions for Husky git hooks.

is_doc_path() {
  case "$1" in
    README.md|AGENTS.md|docs/*|.claude/skills/*|.agents/skills/*)
      return 0
      ;;
    *)
      return 1
      ;;
  esac
}

all_paths_are_docs() {
  while IFS= read -r path; do
    [ -z "$path" ] && continue
    if ! is_doc_path "$path"; then
      return 1
    fi
  done
  return 0
}

run_boundary_checks() {
  if grep -rn '\.innerHTML\s*=' src/client/ --include='*.ts' | grep -v 'dom.ts' | grep -v '\.test\.ts'; then
    echo "ERROR: Direct innerHTML assignment found outside dom.ts. Use setTrustedHTML() instead."
    exit 1
  fi

  if grep -rn 'Math\.random' src/shared/engine/ --include='*.ts' | grep -v '\.test\.ts' | grep -v '= Math\.random'; then
    echo "ERROR: Math.random found in engine code. Use injected rng parameter instead."
    exit 1
  fi

  if grep -rn 'console\.\(log\|warn\|error\)' src/shared/ --include='*.ts' | grep -v '\.test\.ts'; then
    echo "ERROR: console methods found in shared code. Shared layer must be side-effect free."
    exit 1
  fi
}
