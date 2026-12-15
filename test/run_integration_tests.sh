#!/usr/bin/env bash

#
#  Copyright 2026 F5, Inc.
#
#  Licensed under the Apache License, Version 2.0 (the "License");
#  you may not use this file except in compliance with the License.
#  You may obtain a copy of the License at
#
#      http://www.apache.org/licenses/LICENSE-2.0
#
#  Unless required by applicable law or agreed to in writing, software
#  distributed under the License is distributed on an "AS IS" BASIS,
#  WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
#  See the License for the specific language governing permissions and
#  limitations under the License.
#

# Runs the integration test suite against an already-built gateway image
# using the docker compose environment in test/docker-compose.yaml. Invoked
# by the GNUmakefile (make test-integration / make retest) - not intended to
# be run directly, although doing so is harmless.
#
# The suite starts RustFS plus the gateway, seeds test data, then drives
# test/integration/test_api.sh and test_cache_bypass.sh through a matrix of
# gateway configurations. The entrypoint-script tests run first since they
# only need the image, not the compose environment. The compose wrapper, the
# readiness polls and the seeding recipe are shared with make test-run
# through test/integration/compose_stack_lib.sh.
#
# Environment:
#   DOCKER           docker CLI to use (default: docker)
#   NGINX_TYPE       oss or plus (default: oss); plus requires a license.jwt
#                    at /etc/nginx/license.jwt or the repository root
#   UNPRIVILEGED     1 when testing the unprivileged variant image, which
#                    listens on 8080 instead of 80 (default: 0)
#   S3_STYLE         S3 addressing style under test - reaches the gateway
#                    through docker-compose interpolation, whose
#                    ${S3_STYLE:-virtual-v2} fallback supplies the default
#   COMPOSE_PROJECT  docker compose project name (default: ngt) - the
#                    GNUmakefile passes its COMPOSE_PROJECT so `make clean`
#                    tears down the same project this script starts

set -o errexit
set -o nounset
set -o pipefail

nginx_server_proto="http"
nginx_server_host="localhost"
nginx_server_port="8989"

test_server="${nginx_server_proto}://${nginx_server_host}:${nginx_server_port}"
test_fail_exit_code=2
no_dep_exit_code=3

test_dir="$( cd "$( dirname "${BASH_SOURCE[0]}" )" >/dev/null 2>&1 && pwd )"
test_compose_config="${test_dir}/docker-compose.yaml"
dynamic_credentials_compose_config="${test_dir}/docker-compose.dynamic-credentials.yaml"
container_full_uri_compose_config="${test_dir}/docker-compose.container-full-uri.yaml"
secret_file_credentials_compose_config="${test_dir}/docker-compose.secret-file-credentials.yaml"
assume_role_compose_config="${test_dir}/docker-compose.assume-role.yaml"
test_compose_project="${COMPOSE_PROJECT:-ngt}"

# The S3 origin is RustFS (see test/docker-compose.yaml); the AWS CLI, used
# purely as a generic S3 client, talks to it for seeding and object mutation.
s3_origin_server="http://localhost:9090"
s3_origin_user="AKIAIOSFODNN7EXAMPLE"
s3_origin_passwd="wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"
s3_origin_bucket="bucket-1"
test_tls_cert_dir="${TMPDIR:-/tmp}/nginx-s3-gateway-${test_compose_project}-tls"
test_secrets_dir="${TMPDIR:-/tmp}/nginx-s3-gateway-${test_compose_project}-secrets"

DOCKER="${DOCKER:-docker}"
NGINX_TYPE="${NGINX_TYPE:-oss}"
UNPRIVILEGED="${UNPRIVILEGED:-0}"

p() {
  printf "\033[34;1m▶\033[0m "
  echo "$1"
}

e() {
  >&2 echo "$1"
}

if ! { [ "${NGINX_TYPE}" == "oss" ] || [ "${NGINX_TYPE}" == "plus" ]; }; then
  e "Invalid NGINX type: ${NGINX_TYPE} - must be either 'oss' or 'plus'"
  exit ${no_dep_exit_code}
fi

# Validate before the first numeric [ -eq ] comparison: a non-numeric value
# (e.g. UNPRIVILEGED=true) would otherwise print an 'integer expression
# expected' warning and silently select the privileged port 80 branch.
if ! { [ "${UNPRIVILEGED}" == "0" ] || [ "${UNPRIVILEGED}" == "1" ]; }; then
  e "Invalid UNPRIVILEGED value: ${UNPRIVILEGED} - must be 0 or 1"
  exit ${no_dep_exit_code}
fi

# Validate S3_STYLE when set: every downstream consumer fails open - an
# unrecognized value silently selects virtual-style addressing, and an empty
# one (e.g. from a broken workflow expression) falls to the compose file's
# virtual-v2 default - so the suite would pass while testing the wrong style.
# Unset is fine - the compose file supplies the virtual-v2 default. Harness-only check: the runtime image additionally
# accepts 'default' (see docs/getting_started.md), which the suite never
# uses, so do not hoist this into the entrypoint scripts.
if [ -n "${S3_STYLE+x}" ]; then
  case "${S3_STYLE}" in
    virtual|virtual-v2|path) ;;
    *)
      e "Invalid S3_STYLE value: '${S3_STYLE}' - must be 'virtual', 'virtual-v2' or 'path'"
      exit ${no_dep_exit_code}
      ;;
  esac
fi

# The unprivileged image rewrites 'listen 80;' to 'listen 8080;' at build
# time (Dockerfile.unprivileged); every listen-related assertion keys off
# this single value.
if [ "${UNPRIVILEGED}" -eq 1 ]; then
  gateway_listen_port=8080
else
  gateway_listen_port=80
fi

docker_cmd="$(command -v "${DOCKER}" || true)"
if ! [ -x "${docker_cmd}" ]; then
  e "required dependency not found: ${DOCKER} not found in the path or not executable"
  exit ${no_dep_exit_code}
fi

curl_cmd="$(command -v curl || true)"
if ! [ -x "${curl_cmd}" ]; then
  e "required dependency not found: curl not found in the path or not executable"
  exit ${no_dep_exit_code}
fi

# The compose command detection, compose wrapper, gateway readiness poll and
# origin seeding recipe come from the shared stack lib so that make test-run
# stands up exactly the stack this suite tests against. The directive lets
# the linter follow the lib, whose docker_compose_cmd the overlay wrappers
# below read back (their env -u scrub cannot invoke a shell function).
# shellcheck source=test/integration/compose_stack_lib.sh
. "${test_dir}/integration/compose_stack_lib.sh" \
  "${docker_cmd}" "${DOCKER}" "${curl_cmd}" \
  "${test_compose_config}" "${test_compose_project}" \
  "${NGINX_TYPE}" "${gateway_listen_port}" \
  "${test_server}" "${s3_origin_bucket}"

# origin_client (and the aws_cmd lookup, which aborts with the no-dependency
# exit code when the AWS CLI is missing) comes from the shared client lib:
# the cache sub-tests need the identical operator-credential isolation, and
# per-script copies of a security contract drift (GH-593).
. "${test_dir}/integration/s3_client_lib.sh" \
  "${s3_origin_server}" "${s3_origin_user}" "${s3_origin_passwd}"
s3_client_announce

compose_dynamic_credentials() {
  prepare_compose_env

  # The override file nulls the static AWS_* variables, but compose treats a
  # null environment entry as pass-through-from-the-invoking-shell, not
  # unset. Scrub them so an operator's real AWS credentials can neither leak
  # into the test gateway nor bypass the metadata mock.
  env -u AWS_ACCESS_KEY_ID -u AWS_SECRET_ACCESS_KEY -u AWS_SESSION_TOKEN \
    "${docker_compose_cmd[@]}" --profile dynamic-credentials \
    -f "${test_compose_config}" -f "${dynamic_credentials_compose_config}" \
    -p "${test_compose_project}" "$@"
}

compose_container_full_uri() {
  prepare_compose_env

  env -u AWS_ACCESS_KEY_ID -u AWS_SECRET_ACCESS_KEY -u AWS_SESSION_TOKEN \
    "${docker_compose_cmd[@]}" --profile dynamic-credentials \
    -f "${test_compose_config}" -f "${container_full_uri_compose_config}" \
    -p "${test_compose_project}" "$@"
}

compose_secret_file_credentials() {
  prepare_compose_env

  export TEST_SECRETS_DIR="${test_secrets_dir}"

  # Same pass-through trap as compose_dynamic_credentials: the override nulls
  # the static AWS_* variables, so they have to be scrubbed here or the
  # gateway would read them from the environment and never touch the files.
  env -u AWS_ACCESS_KEY_ID -u AWS_SECRET_ACCESS_KEY -u AWS_SESSION_TOKEN \
    "${docker_compose_cmd[@]}" \
    -f "${test_compose_config}" -f "${secret_file_credentials_compose_config}" \
    -p "${test_compose_project}" "$@"
}

compose_assume_role() {
  prepare_compose_env

  # The base compose file pins AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY as
  # literals (the overlay inherits the root pair for the AssumeRole call, so
  # an operator's exported keys cannot leak in), but the overlay's null
  # AWS_SESSION_TOKEN entry means "inherit from the shell" to compose, so an
  # operator's real session token has to be scrubbed here or it would be
  # signed into the AssumeRole call and rejected by the origin.
  env -u AWS_SESSION_TOKEN \
    "${docker_compose_cmd[@]}" \
    -f "${test_compose_config}" -f "${assume_role_compose_config}" \
    -p "${test_compose_project}" "$@"
}

# Configure the compose environment and client/curl endpoints for an HTTP or
# HTTPS S3 origin. Kept as one function so the two origin modes cannot
# drift apart when a new TEST_* knob is added.
# set_test_origin <http|https>
set_test_origin() {
  origin_proto="$1"
  export TEST_S3_SERVER="rustfs"
  export TEST_S3_SERVER_PORT="9000"
  export TEST_S3_SERVER_PROTO="${origin_proto}"
  export TEST_S3_TRUSTED_CERT_PATH="/etc/ssl/certs/ca-certificates.crt"
  export TEST_TLS_CERT_DIR="${test_tls_cert_dir}"
  export TEST_PROXY_CACHE_SLICE_SIZE="1m"
  s3_origin_server="${origin_proto}://localhost:9090"
  # The client lib derives its TLS handling from the endpoint scheme, so
  # re-pointing it is all an origin flip needs.
  s3_client_set_endpoint "${s3_origin_server}"
  if [ "${origin_proto}" = "https" ]; then
    # Mount point of the generated test certificates inside the origin
    # container. RustFS serves TLS only when RUSTFS_TLS_PATH names a
    # directory holding rustfs_cert.pem/rustfs_key.pem - and refuses to
    # start when the path is set but missing or empty, so the HTTP branch
    # must leave the variable empty rather than point at a placeholder.
    export TEST_S3_TLS_PATH="/tls"
  else
    export TEST_S3_TLS_PATH=""
  fi
}

set_http_test_origin() {
  set_test_origin "http"
}

set_https_test_origin() {
  set_test_origin "https"
}

generate_tls_test_certs() {
  mkdir -p "${test_tls_cert_dir}"
  "${docker_cmd}" run --rm --user 0:0 \
    -v "${test_tls_cert_dir}:/certs" \
    --entrypoint /bin/sh nginx-s3-gateway -c '
      set -eu
      rm -f /certs/*
      openssl req -x509 -newkey rsa:2048 -nodes \
        -keyout /certs/ca.key -out /certs/ca.crt -days 1 \
        -subj "/CN=nginx-s3-gateway test CA" >/dev/null 2>&1
      openssl req -newkey rsa:2048 -nodes \
        -keyout /certs/rustfs_key.pem -out /certs/server.csr \
        -subj "/CN=rustfs" >/dev/null 2>&1
      printf "%s\n" \
        "basicConstraints=CA:FALSE" \
        "keyUsage=digitalSignature,keyEncipherment" \
        "extendedKeyUsage=serverAuth" \
        "subjectAltName=DNS:rustfs,DNS:bucket-1.rustfs" > /certs/server.ext
      openssl x509 -req -in /certs/server.csr \
        -CA /certs/ca.crt -CAkey /certs/ca.key -CAcreateserial \
        -out /certs/rustfs_cert.pem -days 1 -extfile /certs/server.ext >/dev/null 2>&1
      chmod 0644 /certs/ca.crt /certs/rustfs_cert.pem
      # The throwaway server key must be readable by the RustFS process,
      # which runs as uid 10001 while this container generates the files as
      # root; the CA key is never read inside a container so it stays 0600.
      chmod 0644 /certs/rustfs_key.pem
      chmod 0600 /certs/ca.key
    '
}

integration_test_data() {
  write_special_character_fixture
  write_large_index_fixture

  p "Starting Docker Compose Environment"
  # COMPOSE_COMPATIBILITY=true Supports older style compose filenames with _ vs -
  COMPOSE_COMPATIBILITY=true compose up -d

  seed_origin_data "${s3_origin_server}"
}

integration_test_listen_directives() {
  p "Verifying rendered listen directives"
  expected_listen_port="${gateway_listen_port}"
  rendered_conf="$(compose exec -T nginx-s3-gateway cat /etc/nginx/conf.d/default.conf)"
  if ! echo "${rendered_conf}" | grep -q "listen[[:space:]]*${expected_listen_port};"; then
    e "rendered default.conf is missing the IPv4 listen directive"
    exit "$test_fail_exit_code"
  fi
  # 02-ipv6-enable.sh injects the IPv6 listen directive only when the
  # container kernel supports IPv6, so assert against the same condition.
  if compose exec -T nginx-s3-gateway test -f /proc/net/if_inet6; then
    if ! echo "${rendered_conf}" | grep -q "listen[[:space:]]*\[::\]:${expected_listen_port};"; then
      e "container kernel supports IPv6 but rendered default.conf has no IPv6 listen directive"
      exit "$test_fail_exit_code"
    fi
  elif echo "${rendered_conf}" | grep -q "\[::\]"; then
    e "container kernel lacks IPv6 but rendered default.conf has an IPv6 listen directive"
    exit "$test_fail_exit_code"
  fi
}

# Proves the gateway actually ran with the AWS signatures version ($1) the
# leg was configured for: a leg that silently started with the wrong version
# would pass its assertions without exercising the signing path it exists to
# test. `|| true` because grep -c exits 1 on a count of zero, which must
# reach the check below rather than abort the script through errexit before
# it can print the diagnostic.
assert_gateway_sig_version() {
  sig_versions_found_count=$(compose logs nginx-s3-gateway | grep -c "AWS Signatures Version: v$1\|AWS v$1 Auth" || true)

  if [ "${sig_versions_found_count}" -lt 3 ]; then
    e "NGINX was not detected as using the correct signatures version - examine logs"
    compose logs nginx-s3-gateway
    exit "$test_fail_exit_code"
  fi
}

integration_test() {
  printf "\033[34;1m▶\033[0m"
  printf "\e[1m Integration test suite for v%s signatures\e[22m\n" "$1"
  printf "\033[34;1m▶\033[0m"
  printf "\e[1m Integration test suite with ALLOW_DIRECTORY_LIST=%s\e[22m\n" "$2"
  printf "\033[34;1m▶\033[0m"
  printf "\e[1m Integration test suite with PROVIDE_INDEX_PAGE=%s\e[22m\n" "$3"
  printf "\033[34;1m▶\033[0m"
  printf "\e[1m Integration test suite with APPEND_SLASH_FOR_POSSIBLE_DIRECTORY=%s\e[22m\n" "$4"
  printf "\033[34;1m▶\033[0m"
  printf "\e[1m Integration test suite with STRIP_LEADING_DIRECTORY_PATH=%s\e[22m\n" "$5"
  printf "\033[34;1m▶\033[0m"
  printf "\e[1m Integration test suite with PREFIX_LEADING_DIRECTORY_PATH=%s\e[22m\n" "$6"

  p "Starting Docker Compose Environment"
  # COMPOSE_COMPATIBILITY=true Supports older style compose filenames with _ vs -
  # DIRECTORY_LISTING_PAGE_SIZE is pinned empty so a value exported in the
  # developer's shell cannot leak through the compose interpolation and
  # paginate these legs' listings (test_api.sh asserts that no 'Next page'
  # link renders when no page size is configured).
  COMPOSE_COMPATIBILITY=true AWS_SIGS_VERSION=$1 ALLOW_DIRECTORY_LIST=$2 PROVIDE_INDEX_PAGE=$3 APPEND_SLASH_FOR_POSSIBLE_DIRECTORY=$4 STRIP_LEADING_DIRECTORY_PATH=$5 PREFIX_LEADING_DIRECTORY_PATH=$6 DIRECTORY_LISTING_PAGE_SIZE="" compose up -d

  wait_for_gateway

  # Run before test_api.sh's STRIP/PREFIX early exits so every rewrite leg
  # checks the viewer-path method policy, not just unprefixed deployments.
  bash "${test_dir}/integration/test_predicate_routing.sh" "${test_server}" false

  p "Starting HTTP API tests (v$1 signatures)"
  echo "  test/integration/test_api.sh \"$test_server\" \"$test_dir\" $1 $2 $3 $4 $5 $6"
  bash "${test_dir}/integration/test_api.sh" "${test_server}" "${test_dir}" "$1" "$2" "$3" "$4" "$5" "$6";

  # We check to see if NGINX is in fact using the correct version of AWS
  # signatures as it was configured to do.
  assert_gateway_sig_version "$1"
}

integration_test_directory_listing_pagination() {
  sigs_version=$1                   # AWS signatures version for the phase
  prefix_leading_directory_path=$2  # "" or an internal prefix such as "/b"

  printf "\033[34;1m▶\033[0m"
  printf "\e[1m Integration test suite for directory listing pagination (v%s signatures, PREFIX_LEADING_DIRECTORY_PATH='%s')\e[22m\n" "${sigs_version}" "${prefix_leading_directory_path}"

  p "Starting Docker Compose Environment"
  # DIRECTORY_LISTING_PAGE_SIZE=2 makes the checked-in fixture set span
  # multiple listing pages, so pagination is provable without seeding
  # thousands of objects. APPEND_SLASH_FOR_POSSIBLE_DIRECTORY is on so the
  # marker's survival across the @trailslash redirect can be asserted.
  # COMPOSE_COMPATIBILITY=true Supports older style compose filenames with _ vs -
  COMPOSE_COMPATIBILITY=true AWS_SIGS_VERSION="${sigs_version}" ALLOW_DIRECTORY_LIST=1 PROVIDE_INDEX_PAGE=0 APPEND_SLASH_FOR_POSSIBLE_DIRECTORY=1 STRIP_LEADING_DIRECTORY_PATH="" PREFIX_LEADING_DIRECTORY_PATH="${prefix_leading_directory_path}" DIRECTORY_LISTING_PAGE_SIZE=2 compose up -d

  wait_for_gateway

  p "Starting directory listing pagination tests (v${sigs_version} signatures)"
  echo "  test/integration/test_directory_listing_pagination.sh \"$test_server\" \"$test_dir\" \"${prefix_leading_directory_path}\""
  bash "${test_dir}/integration/test_directory_listing_pagination.sh" "${test_server}" "${test_dir}" "${prefix_leading_directory_path}"

  # The same signature-version proof integration_test performs: the v2 leg
  # exists to exercise marker signing under SigV2, which is only proven if
  # the gateway actually ran with v2 signatures.
  assert_gateway_sig_version "${sigs_version}"
}

integration_test_index_fallback() {
  local sigs_version=$1 bypass=$2
  p "Testing index delivery fallback (v${sigs_version}, bypass=${bypass})"
  COMPOSE_COMPATIBILITY=true AWS_SIGS_VERSION="${sigs_version}" ALLOW_DIRECTORY_LIST=1 PROVIDE_INDEX_PAGE=1 APPEND_SLASH_FOR_POSSIBLE_DIRECTORY=0 STRIP_LEADING_DIRECTORY_PATH=/tostrip PREFIX_LEADING_DIRECTORY_PATH=/statichost DIRECTORY_LISTING_PAGE_SIZE="" PROXY_CACHE_BYPASS_NO_CACHE="${bypass}" compose up -d
  wait_for_gateway
  bash "${test_dir}/integration/test_index_fallback.sh" "${test_server}" "${test_dir}" \
    "${bypass}" "${s3_origin_server}" "${s3_origin_bucket}" "${s3_origin_user}" "${s3_origin_passwd}"
  assert_gateway_sig_version "${sigs_version}"
}

integration_test_cache_bypass() {
  bypass_setting=$1  # "false" or "true" - passed through compose to the gateway
  # The assertion set follows the setting so that the two can never be passed
  # as a mismatched pair.
  if [ "${bypass_setting}" = "true" ]; then
    bypass_phase="enabled"
  else
    bypass_phase="disabled"
  fi

  printf "\033[34;1m▶\033[0m"
  printf "\e[1m Integration test suite with PROXY_CACHE_BYPASS_NO_CACHE=%s\e[22m\n" "${bypass_setting}"

  # A small slice size lets the cache tests prove both cross-Host sharing for
  # one slice and isolation between different $slice_range values without
  # checking a large binary fixture into the repository.
  export TEST_PROXY_CACHE_SLICE_SIZE="10"

  p "Starting Docker Compose Environment"
  # The six standard configuration values are pinned to a known baseline
  # (the v4 signatures, no-listing configuration) so that URL rewriting
  # configured by the STRIP/PREFIX_LEADING_DIRECTORY_PATH passes cannot leak
  # in. Changing the environment makes compose recreate the gateway
  # container, which discards the proxy cache so that each phase starts with
  # an empty cache. ACCESS_LOG_CACHE_STATUS toggles with the phase so the
  # access-log assertions below get both a cold cache and, in the enabled
  # phase, the bypass configuration their BYPASS assertion needs - without
  # an extra gateway recreation of their own.
  # COMPOSE_COMPATIBILITY=true Supports older style compose filenames with _ vs -
  COMPOSE_COMPATIBILITY=true AWS_SIGS_VERSION=4 ALLOW_DIRECTORY_LIST=0 PROVIDE_INDEX_PAGE=0 APPEND_SLASH_FOR_POSSIBLE_DIRECTORY=0 STRIP_LEADING_DIRECTORY_PATH="" PREFIX_LEADING_DIRECTORY_PATH="" DIRECTORY_LISTING_PAGE_SIZE="" PROXY_CACHE_BYPASS_NO_CACHE="${bypass_setting}" ACCESS_LOG_CACHE_STATUS="${bypass_setting}" compose up -d

  wait_for_gateway

  p "Starting cache bypass tests (phase: ${bypass_phase})"
  echo "  test/integration/test_cache_bypass.sh \"$test_server\" \"$test_dir\" ${bypass_phase} \"${s3_origin_server}\" \"${s3_origin_bucket}\" \"${s3_origin_user}\" \"${s3_origin_passwd}\""
  bash "${test_dir}/integration/test_cache_bypass.sh" "${test_server}" "${test_dir}" "${bypass_phase}" "${s3_origin_server}" "${s3_origin_bucket}" "${s3_origin_user}" "${s3_origin_passwd}"

  # The log assertions read `docker logs` of the phase's gateway container
  # directly (the access log reaches stdout through the base image's
  # /var/log/nginx/access.log symlink), so resolve the container the compose
  # recreation above actually started.
  gateway_container_id="$(compose ps -q nginx-s3-gateway)"
  p "Starting access log cache status tests (phase: ${bypass_phase})"
  echo "  test/integration/test_access_log_cache_status.sh \"$test_server\" ${bypass_phase} \"${docker_cmd}\" \"${gateway_container_id}\""
  bash "${test_dir}/integration/test_access_log_cache_status.sh" "${test_server}" "${bypass_phase}" "${docker_cmd}" "${gateway_container_id}"
}

integration_test_cache_ignore_headers() {
  ignore_headers=$1  # "" or a field list - passed through compose to the gateway
  # The assertion set follows the setting so that the two can never be passed
  # as a mismatched pair.
  if [ -n "${ignore_headers}" ]; then
    ignore_phase="enabled"
  else
    ignore_phase="disabled"
  fi

  printf "\033[34;1m▶\033[0m"
  printf "\e[1m Integration test suite with PROXY_CACHE_IGNORE_HEADERS='%s'\e[22m\n" "${ignore_headers}"

  p "Starting Docker Compose Environment"
  # The six standard configuration values are pinned to the same v4,
  # no-listing baseline the cache bypass passes use, and the bypass setting is
  # pinned off so neither feature can mask the other. Changing the
  # environment makes compose recreate the gateway container, which discards
  # the proxy cache so that each phase starts with an empty cache.
  # COMPOSE_COMPATIBILITY=true Supports older style compose filenames with _ vs -
  COMPOSE_COMPATIBILITY=true AWS_SIGS_VERSION=4 ALLOW_DIRECTORY_LIST=0 PROVIDE_INDEX_PAGE=0 APPEND_SLASH_FOR_POSSIBLE_DIRECTORY=0 STRIP_LEADING_DIRECTORY_PATH="" PREFIX_LEADING_DIRECTORY_PATH="" DIRECTORY_LISTING_PAGE_SIZE="" PROXY_CACHE_BYPASS_NO_CACHE=false PROXY_CACHE_IGNORE_HEADERS="${ignore_headers}" compose up -d

  wait_for_gateway

  p "Starting cache ignore headers tests (phase: ${ignore_phase})"
  echo "  test/integration/test_cache_ignore_headers.sh \"$test_server\" \"$test_dir\" ${ignore_phase} \"${s3_origin_server}\" \"${s3_origin_bucket}\" \"${s3_origin_user}\" \"${s3_origin_passwd}\""
  bash "${test_dir}/integration/test_cache_ignore_headers.sh" "${test_server}" "${test_dir}" "${ignore_phase}" "${s3_origin_server}" "${s3_origin_bucket}" "${s3_origin_user}" "${s3_origin_passwd}"
}

integration_test_cors() {
  # The assertion script receives the same origin the gateway is configured
  # with so that the two can never be passed as a mismatched pair. A
  # concrete origin (not the '*' default) is used so the test proves exact
  # pass-through of a configured value rather than a default the gateway
  # could emit by accident.
  cors_test_origin="http://cors.example"

  printf "\033[34;1m▶\033[0m"
  printf "\e[1m Integration test suite with CORS_ENABLED=true\e[22m\n"

  p "Starting Docker Compose Environment"
  # The six standard configuration values are pinned to the same v4,
  # no-listing baseline the cache legs use so that URL rewriting cannot leak
  # in. Changing the environment makes compose recreate the gateway
  # container, which discards the proxy cache so the 404 assertions cannot
  # be satisfied by entries warmed under a CORS-off configuration. CORS is
  # deliberately enabled with the documented "true" form rather than the
  # normalized "1" so the leg also exercises the parseBoolean path in
  # 01-set-defaults.envsh.
  # COMPOSE_COMPATIBILITY=true Supports older style compose filenames with _ vs -
  # CORS_ALLOW_PRIVATE_NETWORK_ACCESS uses the uppercase spelling deliberately
  # so the leg proves the boolean normalization in 01-set-defaults.envsh
  # reaches the response header as the literal 'true' (GH-600).
  COMPOSE_COMPATIBILITY=true AWS_SIGS_VERSION=4 ALLOW_DIRECTORY_LIST=0 PROVIDE_INDEX_PAGE=0 APPEND_SLASH_FOR_POSSIBLE_DIRECTORY=0 STRIP_LEADING_DIRECTORY_PATH="" PREFIX_LEADING_DIRECTORY_PATH="" DIRECTORY_LISTING_PAGE_SIZE="" CORS_ENABLED=true CORS_ALLOWED_ORIGIN="${cors_test_origin}" CORS_ALLOW_PRIVATE_NETWORK_ACCESS=TRUE compose up -d

  wait_for_gateway

  # test_api.sh is deliberately not run here: it pins the CORS-off side of
  # the GH-496 method policy (OPTIONS rejected with 405, Allow "GET, HEAD",
  # no Access-Control-Allow-Origin), so the CORS-enabled contract lives in
  # the dedicated script.
  p "Starting CORS tests"
  echo "  test/integration/test_cors.sh \"$test_server\" \"$test_dir\" \"${cors_test_origin}\""
  bash "${test_dir}/integration/test_cors.sh" "${test_server}" "${test_dir}" "${cors_test_origin}"
  bash "${test_dir}/integration/test_predicate_routing.sh" "${test_server}" true "${cors_test_origin}"
}

request_status() {
  "${curl_cmd}" --silent --output /dev/null --write-out '%{http_code}' "$@"
}

assert_request_status() {
  expected_status=$1
  description=$2
  shift 2
  actual_status="$(request_status "$@")"
  if [ "${actual_status}" != "${expected_status}" ]; then
    e "FAIL [${description}]: expected HTTP ${expected_status}, got ${actual_status}"
    exit "$test_fail_exit_code"
  fi
}

assert_request_not_status() {
  unexpected_status=$1
  description=$2
  shift 2
  actual_status="$(request_status "$@")"
  if [ "${actual_status}" = "${unexpected_status}" ]; then
    e "FAIL [${description}]: unexpectedly got HTTP ${unexpected_status}"
    exit "$test_fail_exit_code"
  fi
}

assert_gateway_logs_contain() {
  expected_text=$1
  description=$2
  # Capture the logs instead of piping into grep -q: under `set -o pipefail`
  # grep -q exits at the first match and a still-writing `compose logs` dies
  # with SIGPIPE (141), failing the pipeline exactly when the text is found.
  gateway_logs="$(compose logs nginx-s3-gateway 2>&1)"
  if ! grep -qF "${expected_text}" <<< "${gateway_logs}"; then
    e "FAIL [${description}]: expected gateway logs to contain '${expected_text}'"
    exit "$test_fail_exit_code"
  fi
}

start_tls_gateway() {
  trusted_cert_path=$1
  tls_s3_style=${2:-${S3_STYLE:-virtual-v2}}
  tls_s3_server=${3:-rustfs}
  export TEST_S3_TRUSTED_CERT_PATH="${trusted_cert_path}"
  export TEST_S3_SERVER="${tls_s3_server}"
  # --force-recreate because callers stop the gateway between sub-tests and can
  # then start it again with an identical configuration - the hostname
  # validation case does exactly that when S3_STYLE is already `path`. Without a
  # config change to act on, `up -d` decides from the container state it
  # observes, and that state can still read as running milliseconds after
  # `compose stop` returns: compose then reports `Running`, does nothing, and
  # leaves the gateway down until wait_for_gateway times out.
  #
  # Named explicitly so the recreation stops at the gateway. The origin holds
  # the seeded bucket in its container filesystem rather than a volume, so
  # recreating it here would silently empty the bucket every sub-test.
  COMPOSE_COMPATIBILITY=true S3_STYLE="${tls_s3_style}" AWS_SIGS_VERSION=4 ALLOW_DIRECTORY_LIST=1 PROVIDE_INDEX_PAGE=1 APPEND_SLASH_FOR_POSSIBLE_DIRECTORY=1 STRIP_LEADING_DIRECTORY_PATH="" PREFIX_LEADING_DIRECTORY_PATH="" DIRECTORY_LISTING_PAGE_SIZE="" compose up -d --force-recreate nginx-s3-gateway
  wait_for_gateway
}

integration_test_proxy_ssl() {
  p "Testing HTTPS S3 origin certificate verification"
  generate_tls_test_certs
  compose stop || true
  compose rm -f -v || true
  set_https_test_origin
  integration_test_data

  p "Verifying an untrusted HTTPS S3 origin is rejected"
  start_tls_gateway "/etc/ssl/certs/ca-certificates.crt"
  assert_request_not_status 200 "untrusted object origin" "${test_server}/a.txt"
  assert_request_not_status 200 "untrusted directory origin" "${test_server}/b/"
  assert_request_not_status 200 "untrusted index origin" "${test_server}/statichost/"
  assert_gateway_logs_contain "upstream SSL certificate verify error" "untrusted origin verification"

  compose stop nginx-s3-gateway

  p "Verifying a trusted HTTPS S3 origin succeeds"
  start_tls_gateway "/etc/nginx/test-certs/ca.crt"
  assert_request_status 200 "trusted object origin" "${test_server}/a.txt"
  assert_request_status 206 "trusted sliced origin" -H "Range: bytes=0-9" "${test_server}/a.txt"
  assert_request_status 200 "trusted directory origin" "${test_server}/b/"
  assert_request_status 200 "trusted index origin" "${test_server}/statichost/"

  compose stop nginx-s3-gateway

  p "Verifying HTTPS S3 origin hostname validation"
  start_tls_gateway "/etc/nginx/test-certs/ca.crt" "path" "rustfs"
  assert_request_status 200 "trusted path-style origin" "${test_server}/a.txt"

  compose stop nginx-s3-gateway
  start_tls_gateway "/etc/nginx/test-certs/ca.crt" "path" "rustfs-mismatch"
  assert_request_not_status 200 "mismatched origin hostname" "${test_server}/a.txt"
  assert_gateway_logs_contain "upstream SSL certificate does not match" "mismatched origin hostname verification"
}

integration_test_predicate_credentials() {
  local cors credential_logs routing_logs
  p "Testing terminal predicates with cold, unavailable credentials"
  set_http_test_origin
  for cors in false true; do
    compose_dynamic_credentials down --volumes --remove-orphans || true
    # Both caches start empty. The mock answers failures rather than going
    # offline so its log proves whether credentials were requested at all.
    COMPOSE_COMPATIBILITY=true TEST_CREDENTIALS_PATH=/unavailable CORS_ENABLED="${cors}" CORS_ALLOWED_ORIGIN="*" AWS_SIGS_VERSION=4 ALLOW_DIRECTORY_LIST=0 PROVIDE_INDEX_PAGE=0 APPEND_SLASH_FOR_POSSIBLE_DIRECTORY=0 STRIP_LEADING_DIRECTORY_PATH=/route PREFIX_LEADING_DIRECTORY_PATH=/b DIRECTORY_LISTING_PAGE_SIZE="" compose_dynamic_credentials up -d
    wait_for_gateway

    # Observe upstream transport independently of response status. Add a
    # dedicated log without changing the response-header inheritance under
    # test. Also exercise the documented nested custom-regex migration.
    compose_dynamic_credentials exec -T nginx-s3-gateway sh -c '
      set -eu
      printf '\''log_format routing_probe "ROUTING_PROBE|$request_method|$uri|$status|$upstream_addr";\n'\'' > /etc/nginx/conf.d/00-routing-probe.conf
      printf '\''access_log /dev/stdout routing_probe;\n'\'' >> /etc/nginx/conf.d/gateway/s3_server.conf
      printf '\''location ~ ^/legacy-regex$ { return 203; }\n'\'' >> /etc/nginx/conf.d/gateway/s3_server.conf
      sed -i '\''/    location \/ {/a\        location ~ ^/custom-health$ { auth_request off; return 202; }'\'' /etc/nginx/conf.d/default.conf
      pid_file=$(sed -n '\''s/^[[:space:]]*pid[[:space:]]*\([^;]*\);/\1/p'\'' /etc/nginx/nginx.conf)
      master_pid=$(cat "$pid_file")
      old_children=$(cat "/proc/$master_pid/task/$master_pid/children")
      if [ -z "$old_children" ]; then
        echo "Cannot enumerate nginx workers for reload barrier" >&2
        exit 1
      fi
      nginx -t && nginx -s reload || exit 1
      for attempt in 1 2 3 4 5 6 7 8 9 10; do
        drained=1
        for pid in $old_children; do
          if [ -d "/proc/$pid" ]; then drained=0; fi
        done
        if [ "$drained" = 1 ]; then exit 0; fi
        sleep 1
      done
      echo "Old nginx workers did not exit after reload" >&2
      exit 1
    '
    # One response from a new worker is not a barrier: another request can
    # still reach an old worker. Wait for all old master children above.
    assert_request_status 202 "custom regex before rejection" -X POST "${test_server}/custom-health"
    assert_request_status 202 "custom regex before preflight" -X OPTIONS "${test_server}/custom-health"
    assert_request_status 203 "server regex still serves reads" "${test_server}/legacy-regex"
    assert_request_status 405 "nested rejection before server regex" -X POST "${test_server}/legacy-regex"
    if [ "${cors}" = true ]; then
      assert_request_status 204 "nested preflight before server regex" -X OPTIONS "${test_server}/legacy-regex"
    else
      assert_request_status 405 "disabled preflight before server regex" -X OPTIONS "${test_server}/legacy-regex"
    fi
    bash "${test_dir}/integration/test_predicate_routing.sh" "${test_server}" "${cors}"

    credential_logs="$(compose_dynamic_credentials logs ecs-credentials 2>&1)"
    if grep -qF 'GET /unavailable' <<< "${credential_logs}"; then
      e "FAIL: terminal routing fetched credentials"
      exit "$test_fail_exit_code"
    fi
    routing_logs="$(compose_dynamic_credentials logs nginx-s3-gateway 2>&1)"
    if ! grep -q 'ROUTING_PROBE|POST|/a.txt|405|-$' <<< "${routing_logs}" \
      || grep -qE 'ROUTING_PROBE\|.*\|[^-][^|]*$' <<< "${routing_logs}"; then
      e "FAIL: missing terminal transport observation or unexpected upstream request"
      exit "$test_fail_exit_code"
    fi

    # Positive control runs last: prove the metadata log can observe a fetch,
    # and unavailable credentials actually stop an ordinary read request.
    assert_request_status 500 "cold read with unavailable credentials" "${test_server}/a.txt"
    credential_logs="$(compose_dynamic_credentials logs ecs-credentials 2>&1)"
    if ! grep -qF 'GET /unavailable' <<< "${credential_logs}"; then
      e "FAIL: cold read did not query the metadata mock"
      exit "$test_fail_exit_code"
    fi

    # A failed auth_request cannot validate the origin-transport observer.
    # Enable real fixture credentials without restarting the gateway, then
    # require a successful read and a logged upstream address for that read.
    seed_origin_data "${s3_origin_server}"
    compose_dynamic_credentials exec -T ecs-credentials sh -c '
      curl --fail --silent http://127.0.0.1/credentials > /tmp/routing-credentials.tmp &&
      chmod 644 /tmp/routing-credentials.tmp &&
      mv /tmp/routing-credentials.tmp /tmp/routing-credentials.json
    '
    assert_request_status 200 "origin transport positive control" "${test_server}/route/e.txt"
    routing_logs="$(compose_dynamic_credentials logs nginx-s3-gateway 2>&1)"
    if ! grep -qE 'ROUTING_PROBE\|GET\|/route/e[.]txt\|200\|[^-][^|]*$' <<< "${routing_logs}"; then
      e "FAIL: successful read did not produce an origin transport observation"
      exit "$test_fail_exit_code"
    fi
  done
}

integration_test_container_full_uri() {
  local credential_logs
  p "Testing container credentials from AWS_CONTAINER_CREDENTIALS_FULL_URI"
  compose_container_full_uri down --volumes --remove-orphans || true
  set_http_test_origin

  COMPOSE_COMPATIBILITY=true AWS_SIGS_VERSION=4 ALLOW_DIRECTORY_LIST=0 PROVIDE_INDEX_PAGE=0 APPEND_SLASH_FOR_POSSIBLE_DIRECTORY=0 STRIP_LEADING_DIRECTORY_PATH="" PREFIX_LEADING_DIRECTORY_PATH="" DIRECTORY_LISTING_PAGE_SIZE="" compose_container_full_uri up -d
  wait_for_gateway
  seed_origin_data "${s3_origin_server}"

  assert_gateway_logs_contain "Using container credentials from AWS_CONTAINER_CREDENTIALS_FULL_URI" "full URI startup announcement"
  assert_request_status 200 "read with full URI container credentials" "${test_server}/a.txt"

  credential_logs="$(compose_container_full_uri logs ecs-credentials 2>&1)"
  if ! grep -qE '"GET /full-uri-credentials HTTP/[0-9.]+" 200 ' <<< "${credential_logs}"; then
    e "FAIL: the gateway did not fetch credentials from the full URI with its authorization token"
    exit "$test_fail_exit_code"
  fi

  compose_container_full_uri down --volumes --remove-orphans || true
}

integration_test_dynamic_credentials() {
  p "Testing dynamic credential shared-memory caching"
  # Use the profile-aware config and remove its networks as well as its
  # containers. Leaving the fixed metadata subnet behind makes a later run
  # under a different COMPOSE_PROJECT fail with an overlapping-pool error.
  compose_dynamic_credentials down --volumes --remove-orphans || true
  set_http_test_origin

  COMPOSE_COMPATIBILITY=true TEST_CREDENTIALS_PATH=/credentials AWS_SIGS_VERSION=4 ALLOW_DIRECTORY_LIST=0 PROVIDE_INDEX_PAGE=0 APPEND_SLASH_FOR_POSSIBLE_DIRECTORY=0 STRIP_LEADING_DIRECTORY_PATH="" PREFIX_LEADING_DIRECTORY_PATH="" DIRECTORY_LISTING_PAGE_SIZE="" compose_dynamic_credentials up -d
  wait_for_gateway
  seed_origin_data "${s3_origin_server}"

  # Direct index requests bypass location / and need their own credential
  # subrequest before signing (GH-518); keep this the first cache-warming read.
  assert_request_status 200 "dynamic credentials first index request" "${test_server}/gh551-writeguard/index.html"

  # Captured rather than piped into grep -q for the same pipefail/SIGPIPE
  # reason as assert_gateway_logs_contain.
  credential_logs="$(compose_dynamic_credentials logs ecs-credentials 2>&1)"
  if ! grep -qF 'GET /credentials' <<< "${credential_logs}"; then
    e "FAIL [dynamic credential fetch]: the gateway never queried the metadata mock"
    exit "$test_fail_exit_code"
  fi

  # Prove cache reuse behaviorally rather than by counting access-log lines:
  # with the metadata mock stopped, further requests can only succeed if the
  # first fetch was cached in shared memory.
  compose_dynamic_credentials stop ecs-credentials
  assert_request_status 200 "dynamic credentials cached second object request" "${test_server}/b/e.txt"

  if ! compose_dynamic_credentials exec -T nginx-s3-gateway sh -c 'test ! -e /tmp/credentials.json'; then
    e "FAIL [dynamic credential disk exposure]: /tmp/credentials.json must not exist"
    exit "$test_fail_exit_code"
  fi
}

integration_test_secret_file_credentials() {
  p "Testing credentials supplied through mounted secret files"
  compose_secret_file_credentials down --volumes --remove-orphans || true
  set_http_test_origin

  # 0444 because compose bind-mounts a file-based secret with the host file's
  # own permissions: the value is read by the nginx worker user, not by root,
  # so a default-umask 0600 file would be unreadable inside the container.
  mkdir -p "${test_secrets_dir}"
  # Unlink first: the files this function leaves behind are 0444, so a run that
  # was killed before finish() could clean up would make the redirections below
  # fail with EACCES - even for their own owner - and abort the whole suite.
  rm -f "${test_secrets_dir}"/aws_access_key_id "${test_secrets_dir}"/aws_secret_access_key
  printf '%s\n' "${s3_origin_user}" > "${test_secrets_dir}/aws_access_key_id"
  printf '%s\n' "${s3_origin_passwd}" > "${test_secrets_dir}/aws_secret_access_key"
  chmod 0444 "${test_secrets_dir}"/aws_*

  COMPOSE_COMPATIBILITY=true AWS_SIGS_VERSION=4 ALLOW_DIRECTORY_LIST=0 PROVIDE_INDEX_PAGE=0 APPEND_SLASH_FOR_POSSIBLE_DIRECTORY=0 STRIP_LEADING_DIRECTORY_PATH="" PREFIX_LEADING_DIRECTORY_PATH="" DIRECTORY_LISTING_PAGE_SIZE="" compose_secret_file_credentials up -d
  wait_for_gateway
  seed_origin_data "${s3_origin_server}"

  # A signed request only succeeds if the credentials made it out of the files
  # and through the nginx.conf env allowlist into the njs modules - a missing
  # `env AWS_ACCESS_KEY_ID_FILE;` directive shows up here and nowhere else.
  assert_request_status 200 "secret file credentials object request" "${test_server}/a.txt"

  # The point of the feature: the credentials are not in the environment of
  # the gateway process. Captured rather than piped into grep -q for the same
  # pipefail/SIGPIPE reason as assert_gateway_logs_contain: grep -q exits at
  # the first match and the still-writing producer dies with SIGPIPE (141),
  # failing the pipeline - and so passing this check - exactly when the secret
  # is found.
  gateway_env="$(compose_secret_file_credentials exec -T nginx-s3-gateway env 2>&1)"
  if grep -qF "${s3_origin_passwd}" <<< "${gateway_env}"; then
    e "FAIL [secret file credentials]: the secret access key must not be in the container environment"
    exit "$test_fail_exit_code"
  fi
}

integration_test_assume_role() {
  p "Testing STS AssumeRole credential fetching (GH-122)"
  compose_assume_role down --volumes --remove-orphans || true
  set_http_test_origin

  # The origin comes up alone and is seeded before the gateway starts so
  # that the first signed request below, which triggers the STS fetch,
  # cannot race a not-yet-ready origin and break the exactly-one-fetch cache
  # assertion. The AssumeRole caller is the origin's root user - RustFS
  # permits that, where other S3 stores demand a dedicated IAM user - so no
  # caller provisioning is needed.
  COMPOSE_COMPATIBILITY=true compose_assume_role up -d rustfs
  seed_origin_data "${s3_origin_server}"

  COMPOSE_COMPATIBILITY=true AWS_SIGS_VERSION=4 ALLOW_DIRECTORY_LIST=0 PROVIDE_INDEX_PAGE=0 APPEND_SLASH_FOR_POSSIBLE_DIRECTORY=0 STRIP_LEADING_DIRECTORY_PATH="" PREFIX_LEADING_DIRECTORY_PATH="" DIRECTORY_LISTING_PAGE_SIZE="" compose_assume_role up -d
  wait_for_gateway

  # A 200 is only possible if the whole chain worked: the gateway signed
  # AssumeRole with the caller's keys, the origin verified that signature
  # and issued temporary credentials, and the object request signed with
  # them - including the session token, which the origin validates as one
  # of its own - was accepted.
  assert_request_status 200 "assume role object request" "${test_server}/a.txt"

  # The redacted DEBUG Authorization log lines still carry the credential
  # scope, so they prove which keys signed what: the caller's keys must
  # appear with the sts scope and never with the s3 scope, and the s3 scope
  # must carry an STS-issued access key (anything but the caller's).
  # Filtered into variables rather than piped into grep -q, for the
  # pipefail/SIGPIPE reason documented at assert_gateway_logs_contain. The
  # s3-scope check additionally filters on 'Credential=': the DEBUG signing
  # strings carry the scope on a line without any access key, so an
  # unfiltered inverted match would pass no matter which keys signed.
  gateway_logs="$(compose_assume_role logs nginx-s3-gateway 2>&1)"
  static_signature_lines="$(grep -F "Credential=${s3_origin_user}/" <<< "${gateway_logs}" || true)"
  s3_signature_lines="$(grep -F "/s3/aws4_request" <<< "${gateway_logs}" | grep -F "Credential=" || true)"
  if ! grep -qF "/sts/aws4_request" <<< "${static_signature_lines}"; then
    e "FAIL [assume role STS signature]: no sts-scoped signature by ${s3_origin_user} found in the gateway logs"
    exit "$test_fail_exit_code"
  fi
  if [ -z "${s3_signature_lines}" ] || ! grep -qvF "Credential=${s3_origin_user}/" <<< "${s3_signature_lines}"; then
    e "FAIL [assume role S3 signature]: no s3-scoped signature by the assumed credentials found in the gateway logs"
    exit "$test_fail_exit_code"
  fi
  if grep -qF "/s3/aws4_request" <<< "${static_signature_lines}"; then
    e "FAIL [assume role credential leak]: the static credentials signed an S3 request"
    exit "$test_fail_exit_code"
  fi
  sts_fetch_count_before="$(grep -cF 'Fetching credentials via STS AssumeRole' <<< "${gateway_logs}" || true)"
  if [ "${sts_fetch_count_before}" -lt 1 ]; then
    e "FAIL [assume role credential fetch]: no STS fetch found in the gateway logs"
    exit "$test_fail_exit_code"
  fi

  # Cache reuse: a second object request must not add an STS call. Compared
  # as a count delta rather than against an absolute 1 so that the assertion
  # does not depend on how many fetches the first request needed.
  assert_request_status 200 "assume role cached second object request" "${test_server}/b/e.txt"
  gateway_logs="$(compose_assume_role logs nginx-s3-gateway 2>&1)"
  sts_fetch_count_after="$(grep -cF 'Fetching credentials via STS AssumeRole' <<< "${gateway_logs}" || true)"
  if [ "${sts_fetch_count_after}" != "${sts_fetch_count_before}" ]; then
    e "FAIL [assume role credential caching]: the second object request triggered a new STS fetch (${sts_fetch_count_before} before, ${sts_fetch_count_after} after)"
    exit "$test_fail_exit_code"
  fi
}

finish() {
  result=$?
  # Disarm the traps first: a test failure otherwise runs finish twice (ERR,
  # then again when its `exit` fires the EXIT trap), double-dumping logs and
  # re-running the teardown. Cleanup steps are best-effort (`|| true`) so a
  # failing step - e.g. tearing down a compose project that never came up
  # because the run aborted before integration_test_data - cannot trip
  # errexit inside the trap and replace the preserved test exit code.
  trap - EXIT ERR SIGTERM SIGINT

  if [ $result -ne 0 ]; then
    e "Error running tests - outputting container logs"
    compose_dynamic_credentials logs || true
  fi

  p "Cleaning up Docker compose environment"
  compose_dynamic_credentials down --volumes --remove-orphans || true
  # Try a plain removal first: the cert dir is created by the invoking user,
  # so its entries are usually unlinkable without root even though the files
  # themselves are root-owned. Only spin up a root container (1-2s, and
  # impossible once the image has been pruned) when files actually survive
  # the plain attempt.
  rm -f "${test_tls_cert_dir}"/* 2> /dev/null || true
  if [ -d "${test_tls_cert_dir}" ] && [ -n "$(ls -A "${test_tls_cert_dir}" 2> /dev/null)" ]; then
    "${docker_cmd}" run --rm --user 0:0 -v "${test_tls_cert_dir}:/certs" --entrypoint /bin/sh nginx-s3-gateway -c 'rm -f /certs/*' > /dev/null 2>&1 || true
  fi
  rmdir "${test_tls_cert_dir}" 2> /dev/null || true
  # The secret files are created by the invoking user and only ever read from
  # inside the containers, so a plain removal is always enough here.
  rm -f "${test_secrets_dir}"/* 2> /dev/null || true
  rmdir "${test_secrets_dir}" 2> /dev/null || true

  exit ${result}
}
trap finish EXIT ERR SIGTERM SIGINT

### ENTRYPOINT SCRIPT TESTS
# These only need the image and a docker CLI, so they run before the compose
# environment comes up.

p "Testing IPv6 entrypoint script"
bash "${test_dir}/integration/test_entrypoint_ipv6.sh" "${docker_cmd}" "${gateway_listen_port}"

p "Testing settings output entrypoint script"
bash "${test_dir}/integration/test_entrypoint_output_settings.sh" "${docker_cmd}"

p "Testing proxy cache ignore headers entrypoint scripts"
bash "${test_dir}/integration/test_entrypoint_cache_ignore_headers.sh" "${docker_cmd}"

p "Testing access log cache status entrypoint scripts"
bash "${test_dir}/integration/test_entrypoint_access_log_cache_status.sh" "${docker_cmd}"

p "Testing boolean validation entrypoint scripts"
bash "${test_dir}/integration/test_entrypoint_boolean_validation.sh" "${docker_cmd}"

p "Testing file-backed credential entrypoint scripts"
bash "${test_dir}/integration/test_entrypoint_secret_files.sh" "${docker_cmd}"

p "Testing prefix normalization entrypoint script"
bash "${test_dir}/integration/test_entrypoint_prefix_normalization.sh" "${docker_cmd}"

p "Testing standalone predicate-routing version requirement"
bash "${test_dir}/integration/test_standalone_nginx_version.sh" "${docker_cmd}"

p "Testing signature v2 session token guard entrypoint script"
bash "${test_dir}/integration/test_entrypoint_sigv2_session_token.sh" "${docker_cmd}"

p "Testing STS AssumeRole guard entrypoint scripts"
bash "${test_dir}/integration/test_entrypoint_assume_role_guards.sh" "${docker_cmd}"

p "Testing container credentials full URI entrypoint checks"
bash "${test_dir}/integration/test_entrypoint_container_full_uri.sh" "${docker_cmd}"

p "Testing signature v2 instance credential provider guard entrypoint script"
bash "${test_dir}/integration/test_entrypoint_sigv2_instance_providers.sh" "${docker_cmd}"

### INTEGRATION TESTS
# The arguments correspond to gateway configuration values, e.g.
# integration_test 2 0 0 0 "" ""
# AWS_SIGS_VERSION=$1 : any valid AWS Sigs version. Supported values are `2` or `4`
# ALLOW_DIRECTORY_LIST=$2 : boolean value denoted by `0` or `1`
# PROVIDE_INDEX_PAGE=$3 : boolean value denoted by `0` or `1`
# APPEND_SLASH_FOR_POSSIBLE_DIRECTORY=$4 : boolean value denoted by `0` or `1`
# STRIP_LEADING_DIRECTORY_PATH=$5 : prefix to strip from request paths, or ""
# PREFIX_LEADING_DIRECTORY_PATH=$6 : prefix prepended to S3 keys, or ""
# All six are required (the script runs under `set -o nounset`).
#
# These are various invocations of ./test/integration/test_api.sh
# where the flags represent different configurations for that single test
# file.

# The cert dir must exist before the first compose up (docker would create
# a root-owned dir for the bind mount otherwise); the certificates
# themselves are only generated when the TLS phase needs them.
mkdir -p "${test_tls_cert_dir}"
set_http_test_origin
integration_test_data

p "Testing API with AWS Signature V2 and allow directory listing off"
integration_test 2 0 0 0 "" ""

integration_test_listen_directives

compose stop nginx-s3-gateway # Restart with new config

p "Testing API with AWS Signature V2 and allow directory listing on"
integration_test 2 1 0 0 "" ""

compose stop nginx-s3-gateway # Restart with new config

p "Testing API with AWS Signature V2 and static site on"
integration_test 2 0 1 0 "" ""

compose stop nginx-s3-gateway # Restart with new config

p "Testing API with AWS Signature V2 and allow directory listing on and append slash and allow index"
integration_test 2 1 1 1 "" ""

compose stop nginx-s3-gateway # Restart with new config

p "Test API with AWS Signature V4 and allow directory listing off"
integration_test 4 0 0 0 "" ""

compose stop nginx-s3-gateway # Restart with new config

p "Test API with AWS Signature V4 and allow directory listing on and appending /"
integration_test 4 1 0 1 "" ""

compose stop nginx-s3-gateway # Restart with new config

p "Test API with AWS Signature V4 and static site on appending /"
integration_test 4 0 1 1 "" ""

compose stop nginx-s3-gateway # Restart with new config

p "Testing API with AWS Signature V2 and allow directory listing off and prefix stripping on"
integration_test 2 0 0 0 /my-bucket ""

compose stop nginx-s3-gateway # Restart with new config

p "Test API with AWS Signature V4 and prefix leading directory path on"
integration_test 4 0 0 0 "" "/b"

p "Test API with AWS Signature V4 and prefix leading directory path on and prefix stripping on"
integration_test 4 0 0 0 "/tostrip" "/b"

# STRIP_LEADING_DIRECTORY_PATH is a regex fragment; this leg's fragment has
# a capturing group of its own, which must not displace the named capture
# the map binds the path remainder to (test_api.sh asserts the rewrites).
p "Test API with AWS Signature V4, prefix leading directory path on and a capturing group in the stripped prefix"
integration_test 4 0 0 0 "/v(1|2)" "/b"

p "Testing API with AWS Signature V2 and prefix leading directory path"
integration_test 2 0 0 0 "" "/b"

p "Test API with AWS Signature V4 and prefix leading directory path on and directory listing on"
integration_test 4 1 0 0 "" "/b"

p "Test API with AWS Signature V4, prefix leading directory path, prefix stripping and directory listing on"
integration_test 4 1 0 0 "/tostrip" "/b"

p "Test API with AWS Signature V4, prefix leading directory path, directory listing and index page on"
integration_test 4 1 1 1 "" "/statichost"

p "Test API with AWS Signature V4, prefix leading directory path, prefix stripping, directory listing and index page on"
integration_test 4 1 1 1 "/tostrip" "/statichost"

p "Test API with AWS Signature V4, trailing-slash prefix leading directory path and directory listing on"
integration_test 4 1 0 0 "" "/b/"

compose stop nginx-s3-gateway # Restart with new config

p "Testing directory listing pagination with AWS Signature V4"
integration_test_directory_listing_pagination 4 ""

compose stop nginx-s3-gateway # Restart with new config

p "Testing directory listing pagination with AWS Signature V2 and prefix leading directory path"
integration_test_directory_listing_pagination 2 "/b"

compose stop nginx-s3-gateway # Restart with new config

integration_test_index_fallback 2 false
integration_test_index_fallback 4 true

p "Testing proxy cache bypass with PROXY_CACHE_BYPASS_NO_CACHE=false (default)"
integration_test_cache_bypass "false"

compose stop nginx-s3-gateway # Restart with new config

p "Testing proxy cache bypass with PROXY_CACHE_BYPASS_NO_CACHE=true"
integration_test_cache_bypass "true"

compose stop nginx-s3-gateway # Restart with new config

p "Testing proxy cache ignore headers with PROXY_CACHE_IGNORE_HEADERS unset (default)"
integration_test_cache_ignore_headers ""

compose stop nginx-s3-gateway # Restart with new config

p "Testing proxy cache ignore headers with PROXY_CACHE_IGNORE_HEADERS='Cache-Control Expires'"
integration_test_cache_ignore_headers "Cache-Control Expires"

compose stop nginx-s3-gateway # Restart with new config

p "Testing CORS contract with CORS_ENABLED=true"
integration_test_cors

integration_test_proxy_ssl

integration_test_predicate_credentials
integration_test_dynamic_credentials
integration_test_container_full_uri

integration_test_secret_file_credentials

integration_test_assume_role

p "All integration tests complete"
