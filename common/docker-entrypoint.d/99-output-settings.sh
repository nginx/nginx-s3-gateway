#!/bin/sh
#
#  Copyright 2025 F5 Networks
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

# The IPv6 listen directive is injected by 02-ipv6-enable.sh only when the
# kernel supports IPv6 or IPV6_ENABLED forces it (GH-499), so report the
# effective rendered state rather than a configuration value.
if grep -q '^[[:space:]]*listen[[:space:]].*\[::\]' /etc/nginx/conf.d/default.conf 2>/dev/null; then
  ipv6_listen="enabled"
else
  ipv6_listen="disabled"
fi

# The access key id is not secret, but it is not always in the environment:
# when it comes from a file (GH-67) report where it was read from instead of
# printing a blank. The secret key and session token are never reported.
if [ -n "${AWS_ACCESS_KEY_ID:-}" ]; then
  access_key_id="${AWS_ACCESS_KEY_ID}"
elif [ -n "${AWS_ACCESS_KEY_ID_FILE:-}" ]; then
  access_key_id="(read from ${AWS_ACCESS_KEY_ID_FILE})"
else
  access_key_id=""
fi

if [ "${S3_SERVER_PROTO}" = "https" ]; then
  origin_tls_verification="enabled"
else
  origin_tls_verification="disabled (HTTP origin)"
fi

# The role ARN is only honored in AssumeRole mode (GH-122), so report the
# effective state rather than the raw variable. The condition mirrors
# _isAssumeRoleMode in awscredentials.js, including its third leg: without
# non-empty static credentials (direct or _FILE form) njs ignores the role
# ARN and uses the instance credential providers - e.g. with an ECS
# container credentials URI configured alongside a stray role ARN, the
# gateway runs on ECS credentials and this banner must not claim otherwise.
if [ -n "${AWS_ROLE_ARN:-}" ] && [ -z "${AWS_WEB_IDENTITY_TOKEN_FILE:-}" ] \
  && { [ -n "${AWS_ACCESS_KEY_ID:-}" ] || [ -n "${AWS_ACCESS_KEY_ID_FILE:-}" ]; } \
  && { [ -n "${AWS_SECRET_ACCESS_KEY:-}" ] || [ -n "${AWS_SECRET_ACCESS_KEY_FILE:-}" ]; }; then
  sts_assume_role="enabled (${AWS_ROLE_ARN})"
else
  sts_assume_role="disabled"
fi

# CONTAINER_CREDENTIALS_ALLOW_ANY_HOST turns off the plain-http host check on
# AWS_CONTAINER_CREDENTIALS_FULL_URI, so report it where operators look - as
# in effect only when it changes something: the full URI is the credential
# source (no static credentials, ECS relative URI or web identity token file
# wins first) and it is a plain-http URI whose host the check would refuse.
# The host list and the 127.0.0.0/8 pattern match
# 00-check-for-required-env.sh; with the opt-out on, that script lets any
# other host through, so a DNS name such as 127.0.0.1.example.com must not
# count as loopback here. The spellings match gateway_env_lib.sh#parseBoolean,
# which this POSIX script does not source.
container_credentials_any_host="disabled"
case "${CONTAINER_CREDENTIALS_ALLOW_ANY_HOST:-}" in
  [Tt][Rr][Uu][Ee] | [Yy][Ee][Ss] | 1)
    container_credentials_any_host="set, not in effect (no plain-http full URI to a host outside the allowed list is in use)"
    full_uri_lower="$(printf '%s' "${AWS_CONTAINER_CREDENTIALS_FULL_URI:-}" | tr '[:upper:]' '[:lower:]')"
    if [ -z "${AWS_CONTAINER_CREDENTIALS_RELATIVE_URI+x}" ] \
      && [ -z "${AWS_WEB_IDENTITY_TOKEN_FILE+x}" ] \
      && ! { { [ -n "${AWS_ACCESS_KEY_ID:-}" ] || [ -n "${AWS_ACCESS_KEY_ID_FILE:-}" ]; } \
             && { [ -n "${AWS_SECRET_ACCESS_KEY:-}" ] || [ -n "${AWS_SECRET_ACCESS_KEY_FILE:-}" ]; }; }; then
      full_uri_rest="${full_uri_lower#http://}"
      case "${full_uri_rest}" in
        "${full_uri_lower}") full_uri_host="" ;; # not plain http
        \[*) full_uri_host="${full_uri_rest%%]*}]" ;;
        *) full_uri_host="${full_uri_rest%%[:/?]*}" ;;
      esac
      case "${full_uri_host}" in
        "" | localhost | "[::1]" | 169.254.170.2 | 169.254.170.23 | "[fd00:ec2::23]") ;;
        *)
          ipv4_octet='(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])'
          if ! printf '%s' "${full_uri_host}" \
            | grep -Eq "^127\.${ipv4_octet}\.${ipv4_octet}\.${ipv4_octet}\$"; then
            container_credentials_any_host="enabled (plain-http credential fetches to any host)"
          fi
          ;;
      esac
    fi
    ;;
esac

# S3_UPSTREAM and S3_HOST_HEADER are computed per S3_STYLE by
# 01-set-defaults.envsh (sourced by the entrypoint before this script runs),
# so report those rather than assuming the virtual-host form - path style
# keeps the bucket out of the hostname entirely (GH-367).
cat <<EOM
S3 Backend Environment:
  Service: ${S3_SERVICE:-s3}
  Access Key ID: ${access_key_id}
  STS AssumeRole: ${sts_assume_role}
  Container Credentials From Any Host: ${container_credentials_any_host}
  Origin: ${S3_SERVER_PROTO}://${S3_UPSTREAM}
  Host Header: ${S3_HOST_HEADER}
  Origin TLS Verification: ${origin_tls_verification}
  Origin TLS Trusted Certificate: ${S3_TRUSTED_CERT_PATH}
  Region: ${S3_REGION}
  Addressing Style: ${S3_STYLE}
  AWS Signatures Version: v${AWS_SIGS_VERSION}
  DNS Resolvers: ${DNS_RESOLVERS}
  IPv6 Listen: ${ipv6_listen}
  Directory Listing Enabled: ${ALLOW_DIRECTORY_LIST}
  Directory Listing Path Prefix: ${DIRECTORY_LISTING_PATH_PREFIX}
  Directory Listing Page Size: ${DIRECTORY_LISTING_PAGE_SIZE:-}
  Provide Index Pages Enabled: ${PROVIDE_INDEX_PAGE}
  Append slash for directory enabled: ${APPEND_SLASH_FOR_POSSIBLE_DIRECTORY}
  Stripping the following headers from responses: x-amz-;${HEADER_PREFIXES_TO_STRIP}
  Allow the following headers from responses (these take precedence over the above): ${HEADER_PREFIXES_ALLOWED}
  CORS Enabled: ${CORS_ENABLED}
  CORS Allow Private Network Access: ${CORS_ALLOW_PRIVATE_NETWORK_ACCESS}
  Proxy cache using stale setting: ${PROXY_CACHE_USE_STALE}
  Proxy cache bypass on Cache-Control no-cache: ${PROXY_CACHE_BYPASS_NO_CACHE}
  Proxy cache ignoring these S3 response headers: ${PROXY_CACHE_IGNORE_HEADERS}
  Access log includes upstream cache status: ${ACCESS_LOG_CACHE_STATUS}
EOM
