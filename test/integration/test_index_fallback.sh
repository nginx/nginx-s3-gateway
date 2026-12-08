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

# Requires listing/index pages on, STRIP=/tostrip and PREFIX=/statichost.
# Keep objects below the existing statichost prefix to preserve pagination.
set -euo pipefail

test_server=$1
test_dir=$2
bypass=$3
origin_endpoint=$4
origin_bucket=$5
origin_access_key=$6
origin_secret_key=$7

. "$(dirname "${BASH_SOURCE[0]}")/s3_client_lib.sh" \
  "${origin_endpoint}" "${origin_access_key}" "${origin_secret_key}"

tmp_dir="$(mktemp -d)"
object_prefix="statichost/gh649-fallback"
cleanup() {
  origin_client s3 rm --recursive "s3://${origin_bucket}/${object_prefix}/" > /dev/null || true
  rm -rf "${tmp_dir}"
}
trap cleanup EXIT

put_object() {
  origin_client s3 cp --no-progress "$1" "s3://${origin_bucket}/${object_prefix}/$2" > /dev/null
}

request() {
  local expected_status=$1 path=$2
  shift 2
  local status
  status="$(curl --silent --show-error --connect-timeout 3 --max-time 30 \
    -o "${tmp_dir}/body" -w '%{http_code}' "$@" "${test_server}${path}")"
  if [ "${status}" != "${expected_status}" ]; then
    echo "Index fallback: ${path}: expected ${expected_status}, got ${status}" >&2
    cat "${tmp_dir}/body" >&2
    exit 2
  fi
}

assert_listing() {
  if ! grep -qF 'href="/gh649-fallback/keep.txt"' "${tmp_dir}/body"; then
    echo 'Index fallback did not return the original prefix-relative directory listing' >&2
    cat "${tmp_dir}/body" >&2
    exit 2
  fi
}

fixture="${test_dir}/data/${origin_bucket}/statichost/index.html"
put_object "${fixture}" keep.txt
put_object "${fixture}" index.html

# Prime only HEAD. Removing the origin object leaves a successful probe but
# makes the actual GET fail, without relying on a timing race or cache expiry.
request 200 /tostrip/gh649-fallback/index.html --head
origin_client s3 rm "s3://${origin_bucket}/${object_prefix}/index.html" > /dev/null
request 200 /tostrip/gh649-fallback/
assert_listing
request 404 /tostrip/gh649-fallback/index.html
if grep -qF '<Error>' "${tmp_dir}/body"; then
  echo 'Direct index error exposed the origin XML response' >&2
  exit 2
fi

# The listing and index requests must keep separate identities even after
# the failed delivery evaluated and cached its URI and authorization.
request 200 /tostrip/gh649-fallback/
assert_listing

# The inverse must also hold: a listing cached by fallback must not replace
# the index body after the origin object is restored and explicitly refreshed.
if [ "${bypass}" = true ]; then
  put_object "${fixture}" index.html
  request 200 /tostrip/gh649-fallback/ -H 'Cache-Control: no-cache'
  if ! cmp -s "${fixture}" "${tmp_dir}/body"; then
    echo 'Restored index was replaced by a cached fallback listing' >&2
    exit 2
  fi
fi

# A second directory starts with a negative HEAD entry. A direct GET has
# its own cache entry; only a directory no-cache request refreshes the probe.
put_object "${fixture}" negative/keep.txt
request 200 /tostrip/gh649-fallback/negative/
put_object "${fixture}" negative/index.html
request 200 /tostrip/gh649-fallback/negative/index.html
if ! cmp -s "${fixture}" "${tmp_dir}/body"; then
  echo 'Direct index GET did not return the fixture' >&2
  exit 2
fi
request 200 /tostrip/gh649-fallback/negative/
if ! grep -qF 'href="/gh649-fallback/negative/keep.txt"' "${tmp_dir}/body"; then
  echo 'Direct index GET unexpectedly refreshed the negative HEAD entry' >&2
  exit 2
fi
request 200 /tostrip/gh649-fallback/negative/ -H 'Cache-Control: max-age=0, no-cache'
if [ "${bypass}" = true ]; then
  if ! cmp -s "${fixture}" "${tmp_dir}/body"; then
    echo 'Directory no-cache request did not refresh the negative HEAD entry' >&2
    exit 2
  fi
  request 200 /tostrip/gh649-fallback/negative/
  if ! cmp -s "${fixture}" "${tmp_dir}/body"; then
    echo 'Directory refresh did not persist the updated probe cache entry' >&2
    exit 2
  fi
else
  if ! grep -qF 'href="/gh649-fallback/negative/keep.txt"' "${tmp_dir}/body"; then
    echo 'Disabled bypass unexpectedly refreshed the index probe' >&2
    exit 2
  fi
fi

echo "Index fallback and probe-cache tests passed (bypass=${bypass})"
