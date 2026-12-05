cd "$(git rev-parse --show-toplevel)"
SP="./work"
export CODEBURN_TEAM_DATA_DIR="$SP/inst-a"
export CODEBURN_TEAM_GITLAB_URL=http://127.0.0.1:18790 CODEBURN_TEAM_GITLAB_CLIENT_ID=cid CODEBURN_TEAM_GITLAB_CLIENT_SECRET=sec
export CODEBURN_TEAM_GITLAB_REGISTER_GROUPS="*"
export CODEBURN_TEAM_ACCEPT_SESSION_DETAIL=true CODEBURN_TEAM_ACCEPT_FINDINGS=true CODEBURN_TEAM_ACCEPT_COACHING=true
export CODEBURN_TEAM_PUBLIC_URL="${PUB:-http://127.0.0.1:18787}"
exec node --no-deprecation --import tsx src/main.ts team serve --data-dir "$SP/inst-a" --port 18787 --host 127.0.0.1 $EXTRA
