#!/bin/bash
# Tests for how a link gets the S3 browser's IAM role: build_context + build_permissions_context
# (the module's variables and LINK_BROWSER_ROLE) and link_access_key (what the link records).
# `aws`, `np` and `tofu` are stubs on PATH: no AWS or nullplatform call is made.
# Run: bash aws-s3-bucket/tests/link_role_test.sh
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPTS="$HERE/../scripts/aws"
FAILS=0
PASSES=0

check() { # name, expected, actual
  if [ "$2" = "$3" ]; then PASSES=$((PASSES + 1)); else FAILS=$((FAILS + 1)); echo "FAIL: $1 (expected '$2', got '$3')"; fi
}

TMP="$(mktemp -d)"
RUN_ID="roletest$$"
trap 'rm -rf "$TMP" "/tmp/np-service-svc-$RUN_ID" /tmp/np-link-*"$RUN_ID"*' EXIT
mkdir -p "$TMP/bin"

cat > "$TMP/bin/aws" <<'STUB'
#!/bin/bash
printf '%s\n' "$*" >> "$STUB_DIR/aws.calls"
case "$1 $2" in
  "iam list-access-keys") jq -nc --argjson ids "${STUB_KEYS:-[]}" '{AccessKeyMetadata: ($ids | map({AccessKeyId: .}))}' ;;
  "iam create-access-key") echo '{"AccessKey":{"AccessKeyId":"AKIANEWKEY","SecretAccessKey":"newSecretValue"}}' ;;
esac
STUB
cat > "$TMP/bin/np" <<'STUB'
#!/bin/bash
case "$1 $2" in
  "provider list") echo '{"results":[{"id":"P1","data_source":{"stored_keys":["account.region"]}}]}' ;;
  "provider read") echo '{"attributes":{"account":{"region":"us-east-1"}}}' ;;
  "link read") cat "$STUB_LINK" ;;
  "link patch") printf '%s\n' "$6" > "$STUB_DIR/patch.json" ;;
esac
STUB
cat > "$TMP/bin/tofu" <<'STUB'
#!/bin/bash
# tofu -chdir=DIR output -raw NAME
case "$4" in
  role_arn) echo "arn:aws:iam::123456789012:role/np-s3-stub" ;;
  iam_role_name) echo "np-s3-stub" ;;
esac
STUB
chmod +x "$TMP/bin/"*
printf 'aws_profile: ""\nlink_role_trusted_principals: "%s"\n' "arn:aws:iam::123456789012:role/worker" > "$TMP/values.yaml"
printf 'aws_profile: ""\nlink_role_trusted_principals: ""\n' > "$TMP/values-empty.yaml"

ctx() { # action-type, link attributes json, parameters json
  jq -nc --arg id "link-$RUN_ID-$1" --argjson attrs "$2" --argjson params "$3" \
    '{service:{id:("svc-'"$RUN_ID"'"),nrn:"organization=1:account=2:namespace=3",name:"x",attributes:{bucket_name:"the-bucket",bucket_region:"us-east-1"}},link:{id:$id,attributes:$attrs},parameters:$params}'
}

# Runs build_context then build_permissions_context for a link action; prints the stage's
# exit code, and leaves the variables in $TMP/vars.
prepare() { # action-type, context, values-file
  ( export PATH="$TMP/bin:$PATH" STUB_DIR="$TMP" CONTEXT="$2" VALUES="${3:-$TMP/values.yaml}" ACTION_SOURCE=link SERVICE_ACTION_TYPE="$1" SERVICE_PATH="$HERE/.."
    # shellcheck source=/dev/null
    source "$SCRIPTS/build_context" >/dev/null 2>&1 || exit 11
    # shellcheck source=/dev/null
    source "$SCRIPTS/build_permissions_context" >"$TMP/perm.out" 2>&1 || exit 12
    echo "$LINK_BROWSER_ROLE" > "$TMP/browser"
    cp "$TOFU_VAR_FILE" "$TMP/tfvars.json" )
  echo $?
}
tfvar() { jq -c "$1" "$TMP/tfvars.json"; }

# --- build_context + build_permissions_context ---------------------------------
# The rule: every link gets the role while the installation lists who may assume it, none while
# the list is empty. There is no per-link switch.
check "create with a trusted principal: ok" 0 "$(prepare create "$(ctx create '{}' '{"access_level":"read"}')")"
check "create with a trusted principal: role requested" true "$(tfvar .browser_role)"
check "create with a trusted principal: link_access_key is told" true "$(cat "$TMP/browser")"
check "create with a trusted principal: only the configured principal may assume it" '["arn:aws:iam::123456789012:role/worker"]' "$(tfvar .trusted_principal_arns)"
check "the module is not given a credentials mode" null "$(tfvar .credentials)"

check "a browser_enabled false sent by an older form is ignored" true "$(prepare create "$(ctx create '{}' '{"browser_enabled":false}')" >/dev/null; tfvar .browser_role)"
check "a browser_enabled false stored on the link is ignored" true "$(prepare update "$(ctx update '{"browser_enabled":false}' '{"access_level":"read"}')" >/dev/null; tfvar .browser_role)"
check "the module is not given browser_enabled" null "$(tfvar .browser_enabled)"

check "update of an existing link: it gets its role" true "$(prepare update "$(ctx update '{"access_level":"read"}' '{"path_prefix":"uploads"}')" >/dev/null; tfvar .browser_role)"
check "update keeps the stored access level" '"read"' "$(tfvar .access_level)"

check "create without a trusted principal: ok, the application keeps its key" 0 "$(prepare create "$(ctx create '{}' '{"access_level":"read"}')" "$TMP/values-empty.yaml")"
check "create without a trusted principal: no role" false "$(tfvar .browser_role)"
check "create without a trusted principal: link_access_key is told" false "$(cat "$TMP/browser")"
check "create without a trusted principal: no principals sent" '[]' "$(tfvar .trusted_principal_arns)"
check "create without a trusted principal: it says why there is no role" 1 "$(grep -c 'gets no role' "$TMP/perm.out")"
check "update without a trusted principal: ok, the role is removed" 0 "$(prepare update "$(ctx update '{"browser_enabled":true}' '{"access_level":"read"}')" "$TMP/values-empty.yaml")"
check "update without a trusted principal: no role" false "$(tfvar .browser_role)"
check "a list of only commas and spaces is empty" false "$(LINK_ROLE_TRUSTED_PRINCIPALS=' , ,' prepare create "$(ctx create '{}' '{}')" "$TMP/values-empty.yaml" >/dev/null; tfvar .browser_role)"

check "unlink needs no trusted principal" 0 "$(prepare delete "$(ctx delete '{"browser_enabled":true}' '{}')" "$TMP/values-empty.yaml")"
check "unlink sends no list even when one is set" '[]' "$(prepare delete "$(ctx delete '{}' '{}')" >/dev/null; tfvar .trusted_principal_arns)"
check "unlink: tofu destroy removes the role from the state" false "$(tfvar .browser_role)"
check "unlink is not blocked by a bad list" 0 "$(LINK_ROLE_TRUSTED_PRINCIPALS='arn:aws:iam::123456789012:root' prepare delete "$(ctx delete '{}' '{}')")"
check "an env list wins over values.yaml" '["arn:aws:iam::123456789012:role/other"]' "$(LINK_ROLE_TRUSTED_PRINCIPALS=arn:aws:iam::123456789012:role/other prepare create "$(ctx create '{}' '{}')" >/dev/null; tfvar .trusted_principal_arns)"

# --- link_access_key -------------------------------------------------------------
# link-json, browser-role, existing-key-ids-json, action -> exit code; calls and patch recorded.
ensure() {
  rm -f "$TMP/aws.calls" "$TMP/patch.json"
  echo "$1" > "$TMP/link.json"
  ( export PATH="$TMP/bin:$PATH" STUB_DIR="$TMP" STUB_LINK="$TMP/link.json" STUB_KEYS="$3" CONTEXT='{"link":{"id":"L1"}}' IAM_USER_NAME=np-s3-stub LINK_BROWSER_ROLE="$2" OUTPUT_DIR="$TMP" LINK_KEY_ACTION="${4:-ensure}"
    bash "$SCRIPTS/link_access_key" >"$TMP/ensure.out" 2>&1 )
  echo $?
}
patched() { jq -c "$1" "$TMP/patch.json"; }
created() { grep -c 'create-access-key' "$TMP/aws.calls" 2>/dev/null | head -1; }
ROLE='"role_arn":"arn:aws:iam::123456789012:role/np-s3-stub","iam_role_name":"np-s3-stub"'
KEPT="{\"attributes\":{\"aws_access_key_id\":\"AKIAOLD\",$ROLE}}"

check "new link without a role: ok" 0 "$(ensure '{"attributes":{}}' false '[]')"
check "new link without a role: a key is created" 1 "$(created)"
check "new link without a role: the key and user are recorded" '["aws_access_key_id","aws_secret_access_key","iam_user_name"]' "$(patched '.attributes | keys')"
check "new link without a role: no role is recorded" null "$(patched '.attributes.role_arn')"

check "new link with a role: ok" 0 "$(ensure '{"attributes":{}}' true '[]')"
check "new link with a role: key and role recorded together" '["aws_access_key_id","aws_secret_access_key","iam_role_name","iam_user_name","role_arn"]' "$(patched '.attributes | keys')"
check "new link with a role: the role is the module's" '"arn:aws:iam::123456789012:role/np-s3-stub"' "$(patched '.attributes.role_arn')"

check "existing link, first update with a role: ok" 0 "$(ensure '{"attributes":{"aws_access_key_id":"AKIAOLD"}}' true '["AKIAOLD"]')"
check "existing link, first update with a role: the key is kept, not recreated" 0 "$(created)"
check "existing link, first update with a role: only the role is recorded" "{\"attributes\":{$ROLE}}" "$(patched .)"

check "update after the list was emptied: ok" 0 "$(ensure "$KEPT" false '["AKIAOLD"]')"
check "update after the list was emptied: the recorded role is cleared" '{"attributes":{"role_arn":"","iam_role_name":""}}' "$(patched .)"

check "update with nothing to change: ok" 0 "$(ensure "$KEPT" true '["AKIAOLD"]')"
check "update with nothing to change: no patch" 0 "$(test -f "$TMP/patch.json" && echo 1 || echo 0)"
check "no role and none recorded: no patch" 0 "$(ensure '{"attributes":{"aws_access_key_id":"AKIAOLD"}}' false '["AKIAOLD"]' >/dev/null; test -f "$TMP/patch.json" && echo 1 || echo 0)"

check "unlink deletes the user's keys" 0 "$(ensure '{"attributes":{}}' true '["AKIA1","AKIA2"]' delete-all)"
check "unlink deleted both keys" 2 "$(grep -c 'delete-access-key' "$TMP/aws.calls")"
check "unlink does not patch the link" 0 "$(test -f "$TMP/patch.json" && echo 1 || echo 0)"
check "the secret is not printed" 0 "$(grep -c newSecretValue "$TMP/ensure.out")"

if [ "$FAILS" -gt 0 ]; then echo "$FAILS failed, $PASSES passed"; exit 1; fi
echo "all $PASSES checks passed"
