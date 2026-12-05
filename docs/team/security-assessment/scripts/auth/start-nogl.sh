cd "$(git rev-parse --show-toplevel)"
SP="./work"
export CODEBURN_TEAM_DATA_DIR="$SP/inst-a"
export CODEBURN_TEAM_ACCEPT_SESSION_DETAIL=true CODEBURN_TEAM_ACCEPT_FINDINGS=true CODEBURN_TEAM_ACCEPT_COACHING=true
exec node --no-deprecation --import tsx src/main.ts team serve --data-dir "$SP/inst-a" --port 18787 --host 127.0.0.1 $EXTRA
