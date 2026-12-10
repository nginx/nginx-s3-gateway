# Development Guide

## Integrating with AWS Signature

Update the following files when enhancing `nginx-s3-gateway` to integrate with AWS signature whenever AWS releases a
new version of signature or you have a new PR:

- NGINX Proxy: [`/etc/nginx/conf.d/default.conf`](/common/etc/nginx/templates/default.conf.template)
- AWS Credentials Lib: [`/etc/nginx/include/awscredentials.js`](/common/etc/nginx/include/awscredentials.js)
- AWS Signature Lib per version:
  - [`/etc/nginx/include/awssig2.js`](/common/etc/nginx/include/awssig2.js)
  - [`/etc/nginx/include/awssig4.js`](/common/etc/nginx/include/awssig4.js)
- S3 Integration Lib: [`/etc/nginx/include/s3gateway.js`](/common/etc/nginx/include/s3gateway.js)
- Common Lib for all of NJS: [`/etc/nginx/include/utils.js`](/common/etc/nginx/include/utils.js)

![AWS signature flow across the njs modules](./img/nginx-s3-gateway-signature-flow.png)

The flow above signs proxied client requests. Requests the gateway originates
itself - the STS `AssumeRole` credential fetch (GH-122) - are signed by
`awssig4.signRequestV4`, which takes every request component as an explicit
parameter and bypasses the signing-key cache (whose entries are bound to the
date and access key id, but not to a region/service pair) so an `sts`-scoped
key can never poison the S3 signatures.

## Extending the Gateway

### Extending gateway configuration via container images

#### `conf.d` Directory

On the container image, all files with the extension `.conf` in the
directory `/etc/nginx/conf.d` will be loaded into the configuration
of the base `http` block within the main NGINX configuration.

This allows for extension of the configuration by adding additional
configuration files into the container image extending the base
gateway image.

#### Stub Files

The NGINX configuration templates render into `/etc/nginx/conf.d` when the
container starts. The gateway ships three empty stub files in the `gateway/`
subdirectory that exist purely as extension points:

- [`/etc/nginx/conf.d/gateway/s3_server.conf`](/common/etc/nginx/templates/gateway/s3_server.conf.template)
- [`/etc/nginx/conf.d/gateway/s3_location.conf`](/common/etc/nginx/templates/gateway/s3_location.conf.template)
- [`/etc/nginx/conf.d/gateway/s3listing_location.conf`](/common/etc/nginx/templates/gateway/s3listing_location.conf.template)

Each of these files can be overwritten in a container image that inherits
from the S3 Gateway container image, so that additional NGINX configuration
directives can be inserted into the gateway configuration.

Two similarly located files in the same directory are *not* extension points
— the entrypoint writes their contents at container start:

- [`/etc/nginx/conf.d/gateway/s3_proxy_ssl.conf`](/common/etc/nginx/templates/gateway/s3_proxy_ssl.conf.template)
  receives the upstream TLS verification directives whenever
  `S3_SERVER_PROTO=https`. To verify a private or self-signed S3 origin
  against a custom CA bundle, set `S3_TRUSTED_CERT_PATH` instead of editing
  this file.
- [`/etc/nginx/conf.d/gateway/proxy_ignore_headers.conf`](/common/etc/nginx/templates/gateway/proxy_ignore_headers.conf.template)
  receives a `proxy_ignore_headers` directive when
  `PROXY_CACHE_IGNORE_HEADERS` is set, and stays empty otherwise. Set that
  variable instead of editing this file.

#### Predicate routing and custom locations

The gateway uses predicate locations (GH-609) nested inside `location /` to
reject unsupported methods and answer CORS preflights. A matching nested
predicate finishes lookup **before server-level regex locations are checked**.
The shipped `*/index.html` regex is explicitly excluded from these predicates
to preserve its sanitized method-rejection responses.

When upgrading a deployment with custom regex locations in `s3_server.conf`,
check whether those handlers must still receive non-read requests. Such a
handler can now be preempted by the gateway's 405 or preflight 204 response.
To preserve its precedence, override `default.conf.template` and place the
applicable regex alongside the predicate locations inside `location /`, for
example:

```nginx
location / {
    location ~ ^/custom-health$ {
        auth_request off;
        return 200;
    }

    # Keep the gateway's predicate locations and remaining directives here.
}
```

Regex locations at that nesting level are checked before its predicates.
Review inherited directives when moving a handler: the example explicitly
disables the parent's credential `auth_request`. Custom handlers that must
apply beneath other, longer prefix locations need placement appropriate to
those prefixes as well. Exact matches and longer custom prefix locations
also bypass the predicates under `/`, just like the shipped health/SOAP
prefixes. See the [location lookup documentation][location-lookup].

[location-lookup]: https://nginx.org/en/docs/http/ngx_http_core_module.html#location

### Examples

In the [examples/ directory](/examples), there are `Dockerfile` examples that
show how to extend the base functionality of the NGINX S3 Gateway by adding
additional modules.

- [Enabling Brotli Compression in Docker](/examples/brotli-compression)
- [Enabling GZip Compression in Docker](/examples/gzip-compression)
- [Installing Modsecurity in Docker](/examples/modsecurity)

## Testing

The `GNUmakefile` (GNU Make 4.x) is the only supported interface for build and
test workflows. The test logic lives in `test/run_unit_tests.sh` and
`test/run_integration_tests.sh`, which make drives; the legacy `test.sh`
script is deprecated and only forwards to the equivalent make targets — do
not invoke it directly.

Automated tests require `docker`, `docker compose`, `curl`, `md5sum` (or `md5`
on macOS), and the [AWS CLI](https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html)
(used as a generic S3 client against the RustFS test origin) to be
installed; run `make check-tools` to verify all prerequisites are present.

To build the gateway image and run the full unit and integration test suite:

```text
$ make test                  # NGINX OSS (default)
$ make test NGINX_TYPE=plus  # NGINX Plus
```

NGINX Plus builds require your NGINX repository certificates
(`nginx-repo.crt` and `nginx-repo.key`) in the `plus/etc/ssl/nginx`
directory, a `docker login private-registry.nginx.com` (the Plus base image
is pulled from NGINX's private registry), and a `license.jwt` in the
repository root or at `/etc/nginx/license.jwt` for the integration tests.

Other useful targets:

- `make retest` — rerun tests against the already-built image. Note that unit
  tests import the njs modules baked into the image, so after editing
  `common/etc/nginx/include/*.js` use `make test` to rebuild first.
- `make test-unit` / `make test-integration` — run just the unit or just the
  integration half of the suite against the already-built image.
- `make test-run` — bring up the integration stack (gateway on
  `http://localhost:8989`, seeded S3 origin on `http://localhost:9090`,
  credentials in `test/docker-compose.yaml`) and stream the gateway logs; a
  single Ctrl-C tears it down (`make clean` if a run is ever left behind, for
  example after repeated Ctrl-Cs interrupted the teardown). Directory
  listing and append-slash are on and index pages are off with SigV4 by
  default, so the root URL shows the object listing; override
  any gateway setting the compose file passes through per run, e.g.
  `make test-run ALLOW_DIRECTORY_LIST=false AWS_SIGS_VERSION=2`. It shares
  the compose project and host ports with `make test-integration`, so run
  one at a time.
- `make test-latest-njs` / `make test-unprivileged` — build and test the
  image variants.
- `make test-examples` — build and verify the example Dockerfiles under
  `examples/` for `NGINX_TYPE` (`oss` default, or `plus`).
- `make test-matrix` — reproduce the CI matrix locally.
- `make test S3_STYLE=path` (or `virtual` / `virtual-v2`) — reproduce a single
  CI matrix leg; plain `make test` covers only the default `virtual-v2` style.
- `make lint` — run the linters (checkmake + shellcheck).

Run `make help` for the full target list.

Agent users can also run an adaptive live smoke test of the gateway via the
skill in `.claude/skills/smoke-test/`, which exercises features the fixed
integration matrix does not cover.

### Adding tests

Unit tests live in `test/unit/` and run under the njs CLI inside the built
image. New files are discovered automatically: `test/run_unit_tests.sh` runs
every `test/unit/*_test.js` file twice — once with and once without
`AWS_SESSION_TOKEN` — so no wiring is needed. Environment variables that a
module under test reads at import time belong in the `unit_test_env` list in
that runner.

Integration tests live in `test/integration/` and are driven by
`test/run_integration_tests.sh`, which starts the compose environment
(`test/docker-compose.yaml`, with the
`test/docker-compose.dynamic-credentials.yaml` override supplying an ECS
credential-endpoint mock for the dynamic-credentials phase, the
`test/docker-compose.secret-file-credentials.yaml` override supplying the
static credentials as mounted secret files, and the
`test/docker-compose.assume-role.yaml` override switching the gateway to STS
AssumeRole credentials for the assume-role phase), seeds the RustFS S3 origin with
the fixtures in `test/data/` (the compose wrapper, readiness poll and seeding recipe
live in `test/integration/compose_stack_lib.sh`, shared with `make test-run`), and
invokes the test scripts across a matrix of
gateway configurations, including HTTPS origins with TLS verification and a
CORS-enabled phase. New
shell scripts under `test/` and `test/integration/` are picked up by
`make lint` automatically and must pass `shellcheck --severity=warning`.
Nine of the eleven `test_entrypoint_*.sh` scripts source
`test/integration/entrypoint_test_lib.sh` for the shared `docker run` wrapper and
the validation and banner assertions; the baseline container environment lives
there, so a newly required gateway variable is added in one place. The other two
invoke `docker run` directly: `test_entrypoint_ipv6.sh` needs none of the
baseline gateway variables, and `test_entrypoint_output_settings.sh` varies
`S3_STYLE`, which the baseline pins.

The make targets guard against image/target mismatches: the variant targets
(`retest-latest-njs`, `retest-unprivileged`) verify the floating
`nginx-s3-gateway` tag actually points at the matching variant image, and the
non-variant targets verify the inverse, failing with an actionable error
instead of a confusing test failure.
