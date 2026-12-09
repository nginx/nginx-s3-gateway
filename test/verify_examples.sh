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

# Builds and verifies the example Dockerfiles under examples/
# (gzip-compression, brotli-compression, modsecurity) for NGINX_TYPE (oss or
# plus). Invoked by the GNUmakefile (make test-examples) and by the CI
# workflow.
#
# For each example image, verifies in an isolated (--network none) container:
#   1. curl is present in the final image (required by
#      00-check-for-required-env.sh for EC2 IMDS probing);
#   2. 00-check-for-required-env.sh, 01-set-defaults.envsh, and
#      20-envsubst-on-templates.sh succeed with the baseline gateway env;
#   3. nginx -T succeeds (loading the dynamic modules and parsing the
#      rendered gateway configuration and any example rulesets);
#   4. the example's expected module files and configuration directives are
#      present in the dumped configuration.
#
# Usage: verify_examples.sh [oss|plus]
#
# Environment:
#   DOCKER      docker CLI to use (default: docker)

set -o errexit
set -o nounset
set -o pipefail

DOCKER="${DOCKER:-docker}"
script_dir="$( cd "$( dirname "${BASH_SOURCE[0]}" )" >/dev/null 2>&1 && pwd )"
repo_dir="$( cd "${script_dir}/.." >/dev/null 2>&1 && pwd )"

flavor="${1:-oss}"

usage_exit_code=2
verify_fail_exit_code=3

case "${flavor}" in
  oss | plus) ;;
  *)
    >&2 echo "unknown flavor '${flavor}' - must be oss or plus"
    exit ${usage_exit_code}
    ;;
esac

p() {
  printf "\033[34;1m▶\033[0m "
  echo "$1"
}

fail() {
  >&2 echo "FAIL: $1"
  shift
  for line in "$@"; do
    >&2 echo "      ${line}"
  done
  exit ${verify_fail_exit_code}
}

license_args=()
license_snippet="true"
if [ "${flavor}" = "plus" ]; then
  if ! "${DOCKER}" image inspect "nginx-s3-gateway:plus" > /dev/null 2>&1; then
    >&2 echo "ERROR: 'nginx-s3-gateway:plus' image not found locally; run 'make build NGINX_TYPE=plus' first"
    exit ${usage_exit_code}
  fi
  # shellcheck source=test/plus_license_lib.sh
  . "${script_dir}/plus_license_lib.sh"
  if ! resolvePlusLicenseInto; then
    >&2 echo "${plus_license_not_found_message}"
    exit ${usage_exit_code}
  fi
  license_args=(-e "NGINX_LICENSE_JWT=${plus_license_jwt}")
  license_snippet="/docker-entrypoint.d/40-env-to-license.sh > /dev/null"
fi

# Runs a shell snippet in the given image with the gateway's required
# environment and no network, mirroring test/verify_image.sh.
# MSYS_NO_PATHCONV=1 added to resolve automatic path conversion
# https://github.com/docker/for-win/issues/6754#issuecomment-629702199
runInExampleImage() {
  local image_ref="$1"
  local snippet="$2"
  MSYS_NO_PATHCONV=1 "${DOCKER}" run --rm \
    --network none \
    -e S3_BUCKET_NAME=test-bucket \
    -e S3_SERVER=s3.example.com \
    -e S3_SERVER_PORT=9000 \
    -e S3_SERVER_PROTO=http \
    -e S3_REGION=us-east-1 \
    -e S3_STYLE=virtual-v2 \
    -e ALLOW_DIRECTORY_LIST=false \
    -e PROVIDE_INDEX_PAGE=false \
    -e APPEND_SLASH_FOR_POSSIBLE_DIRECTORY=false \
    -e CORS_ENABLED=false \
    -e AWS_ACCESS_KEY_ID=verify \
    -e AWS_SECRET_ACCESS_KEY=verify \
    -e AWS_SIGS_VERSION=4 \
    -e DNS_RESOLVERS=127.0.0.1 \
    -e STRIP_LEADING_DIRECTORY_PATH=/verify \
    -e PREFIX_LEADING_DIRECTORY_PATH=/verified \
    "${license_args[@]+"${license_args[@]}"}" \
    --entrypoint /bin/sh "${image_ref}" -c "${snippet}" 2>&1
}

examples=(
  gzip-compression
  brotli-compression
  modsecurity
)

for example in "${examples[@]}"; do
  example_dir="${repo_dir}/examples/${example}"
  dockerfile="${example_dir}/Dockerfile.${flavor}"
  image_tag="nginx-s3-gateway-example-${example}:${flavor}"

  p "Building example '${example}' (${dockerfile})"
  "${DOCKER}" build -f "${dockerfile}" --tag "${image_tag}" "${example_dir}"

  p "Verifying example '${example}' (${image_tag})"

  case "${example}" in
    gzip-compression)
      module_check="true"
      expected_directives=("gzip on;")
      ;;
    brotli-compression)
      module_check="test -f /usr/lib/nginx/modules/ngx_http_brotli_filter_module.so && test -f /usr/lib/nginx/modules/ngx_http_brotli_static_module.so"
      expected_directives=(
        "load_module modules/ngx_http_brotli_filter_module.so;"
        "brotli on;"
      )
      ;;
    modsecurity)
      module_check="test -f /usr/lib/nginx/modules/ngx_http_modsecurity_module.so"
      expected_directives=(
        "load_module modules/ngx_http_modsecurity_module.so;"
        "modsecurity on;"
      )
      ;;
  esac

  verify_output="$(runInExampleImage "${image_tag}" "
    command -v curl > /dev/null \
    && ${module_check} \
    && /docker-entrypoint.d/00-check-for-required-env.sh > /dev/null \
    && . /docker-entrypoint.d/01-set-defaults.envsh \
    && /docker-entrypoint.d/20-envsubst-on-templates.sh > /dev/null \
    && ${license_snippet} \
    && nginx -T 2>&1
  ")" || fail "verification or nginx -T failed in ${image_tag}:" "${verify_output}"

  # Use a here-string rather than piping `echo "${verify_output}"` into
  # `grep -qF`: `nginx -T` dumps all included files, so when `grep -qF` matches
  # early and closes the pipe while `echo` still has >64 KB buffered, `echo`
  # exits 141 (SIGPIPE) and fails the check under `set -o pipefail`.
  for directive in "${expected_directives[@]}"; do
    if ! grep -qF "${directive}" <<< "${verify_output}"; then
      fail "expected directive '${directive}' not found in nginx -T output for ${image_tag}"
    fi
  done

  echo "  PASS: ${image_tag} built, curl present, entrypoint + nginx -T ok"
done

echo "All ${#examples[@]} ${flavor} example images verified"
