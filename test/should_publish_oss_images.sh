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

# Decides whether the CI workflow should build and publish the OSS gateway
# images on a run targeting main. Prints "true" or "false" on stdout.
#
# Scheduled and manual runs always publish ("true") so weekly base-image OS
# updates are picked up. For push events on main, inspects the live
# org.opencontainers.image.revision label on all three published tags
# (latest, unprivileged-oss, latest-njs-oss) across both architectures
# (linux/amd64, linux/arm64) in every supplied registry repository (GHCR and
# Docker Hub) and compares that revision against the target commit. Comparing
# against the live published revision (rather than github.event.before) ensures
# that if an earlier pending run on main was superseded by concurrency or
# failed mid-publish (including between GHCR and Docker Hub), its gateway
# changes are still published by the next run.
#
# Fails safe to "true" whenever any tag is missing the label, the registries,
# tags, or architectures disagree, the revision is not an ancestor of the
# target commit in the local repository, or any file affecting the published
# OSS images changed between the published revision and the target commit.
#
# Usage: should_publish_oss_images.sh <event-name> <target-sha> <image-repo> [<image-repo> ...]
#
# Environment:
#   DOCKER                  docker CLI to use (default: docker)
#   PUBLISHED_SHA_OVERRIDE  optional test hook; when set, skips querying the
#                           registries and uses this value as the published SHA

set -o errexit
set -o nounset
set -o pipefail

DOCKER="${DOCKER:-docker}"

event_name="${1:-}"
target_sha="${2:-}"
shift $(( $# >= 2 ? 2 : $# ))
image_repos=("$@")

if [ "${event_name}" != "push" ]; then
  echo "true"
  exit 0
fi

if ! [[ "${target_sha}" =~ ^[0-9a-f]{40}$ ]]; then
  echo "true"
  exit 0
fi

published_sha=""

if [ "${PUBLISHED_SHA_OVERRIDE+set}" = "set" ]; then
  published_sha="${PUBLISHED_SHA_OVERRIDE}"
else
  if [ "${#image_repos[@]}" -eq 0 ]; then
    echo "true"
    exit 0
  fi

  for image_repo in "${image_repos[@]}"; do
    if [ -z "${image_repo}" ]; then
      echo "true"
      exit 0
    fi

    for tag in latest unprivileged-oss latest-njs-oss; do
      if ! pair="$("${DOCKER}" buildx imagetools inspect "${image_repo}:${tag}" \
        --format '{{index (index .Image "linux/amd64").Config.Labels "org.opencontainers.image.revision"}}|{{index (index .Image "linux/arm64").Config.Labels "org.opencontainers.image.revision"}}' 2>/dev/null)"; then
        echo "true"
        exit 0
      fi

      amd64_sha="${pair%%|*}"
      arm64_sha="${pair#*|}"

      if ! [[ "${amd64_sha}" =~ ^[0-9a-f]{40}$ ]] || [ "${amd64_sha}" != "${arm64_sha}" ]; then
        echo "true"
        exit 0
      fi

      if [ -z "${published_sha}" ]; then
        published_sha="${amd64_sha}"
      elif [ "${published_sha}" != "${amd64_sha}" ]; then
        echo "true"
        exit 0
      fi
    done
  done
fi

if ! [[ "${published_sha}" =~ ^[0-9a-f]{40}$ ]]; then
  echo "true"
  exit 0
fi

if ! git cat-file -e "${published_sha}^{commit}" 2>/dev/null; then
  echo "true"
  exit 0
fi

if ! git merge-base --is-ancestor "${published_sha}" "${target_sha}" 2>/dev/null; then
  echo "true"
  exit 0
fi

# --no-renames ensures a file moved out of common/ or oss/ into an unwatched
# directory still reports its deleted path under common/ or oss/.
if ! changed_files="$(git diff --no-renames --name-only "${published_sha}" "${target_sha}" 2>/dev/null)"; then
  echo "true"
  exit 0
fi

if [ -z "${changed_files}" ]; then
  echo "false"
  exit 0
fi

# Files that can affect the published OSS images (base, unprivileged, latest-njs)
# or the workflow that builds and publishes them.
image_input_pattern='^(Dockerfile\.(oss|unprivileged|latest-njs)$|\.dockerignore$|common/|oss/|\.github/workflows/s3-gateway\.yml$)'

# Use a here-string rather than a pipe into `grep -qE`: under `set -o pipefail`,
# an early match in `grep -q` can close the pipe before `printf` finishes on a
# large list and exit 141 (SIGPIPE), which would take the wrong branch.
if grep -qE "${image_input_pattern}" <<< "${changed_files}"; then
  echo "true"
else
  echo "false"
fi
