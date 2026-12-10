/*
 *  Copyright 2023 F5, Inc.
 *
 *  Licensed under the Apache License, Version 2.0 (the "License");
 *  you may not use this file except in compliance with the License.
 *  You may obtain a copy of the License at
 *
 *      http://www.apache.org/licenses/LICENSE-2.0
 *
 *  Unless required by applicable law or agreed to in writing, software
 *  distributed under the License is distributed on an "AS IS" BASIS,
 *  WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 *  See the License for the specific language governing permissions and
 *  limitations under the License.
 */

/**
 * @module awscredentials
 * @alias AwsCredentials
 */

/**
 * @typedef {Object} Credentials
 * @property {string} accessKeyId - AWS access key ID
 * @property {string} secretAccessKey - AWS secret access key
 * @property {string | null} sessionToken - AWS session token
 * @property {string | null} expiration - Expiration timestamp of the credentials
 */

import awssig4 from "./awssig4.js";
import utils   from "./utils.js";

const fs = require('fs');
const mod_xml = require('xml');

/**
 * Constant base URI to fetch credentials together with the credentials relative URI, see
 * https://docs.aws.amazon.com/AmazonECS/latest/developerguide/task-iam-roles.html for more details.
 * @type {string}
 */
const ECS_CREDENTIAL_BASE_URI = 'http://169.254.170.2';

/**
 * URL to EC2 Instance Metadata Service (IMDS) token endpoint
 * @see {@link https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/instancedata-data-retrieval.html| EC2 Instance Metadata Service}
 * @type {string}
 */
const EC2_IMDS_TOKEN_ENDPOINT = 'http://169.254.169.254/latest/api/token';

/**
 * URL to EC2 Instance Metadata Service (IMDS) security credentials endpoint
 * @type {string}
 */
const EC2_IMDS_SECURITY_CREDENTIALS_ENDPOINT = 'http://169.254.169.254/latest/meta-data/iam/security-credentials/';

/**
 * URL to EKS Pod Identity Agent credentials endpoint, used when
 * AWS_CONTAINER_CREDENTIALS_FULL_URI does not name one
 * @type {string}
 */
const EKS_POD_IDENTITY_AGENT_CREDENTIALS_ENDPOINT = 'http://169.254.170.23/v1/credentials'

/**
 * IP literals that AWS_CONTAINER_CREDENTIALS_FULL_URI may name over plain
 * http: IPv6 loopback and the ECS and EKS container credential addresses.
 * Addresses in 127.0.0.0/8 are matched separately, and 'localhost' is fetched
 * from 127.0.0.1 (see _resolveContainerCredentialsUri). Together these are
 * the standard spellings of the hosts botocore's ContainerMetadataFetcher and
 * the JavaScript SDK's checkUrl allow. Other host names are refused: NGINX resolves them through
 * DNS, not /etc/hosts, so nothing keeps the answer on loopback.
 * @type {string[]}
 */
const CONTAINER_CREDENTIALS_HTTP_ALLOWED_IPS = [
    '::1', '169.254.170.2', '169.254.170.23', 'fd00:ec2::23'
];

/**
 * A full URI the gateway accepts: scheme, then a host made only of letters,
 * digits, dots, dashes and underscores (container and compose service names
 * may contain '_') or a bracketed IPv6 literal (which must contain two
 * colons: ngx.fetch refuses a bracketed IPv4 address and forms such as '[:]'), then an optional port, then
 * '/', '?' or the end. _resolveContainerCredentialsUri also refuses '?'
 * right after a bracketed IPv6 literal or its port, which NGINX's URL parser
 * does not accept. The narrow host grammar keeps the host that the
 * check sees the same as the host ngx.fetch connects to: NGINX ends the host
 * only at ':', '/' or '?', so a looser pattern would let
 * 'http://127.0.0.1#.example.com/' pass as 127.0.0.1 while NGINX looks up
 * '127.0.0.1#.example.com' in DNS.
 * @type {RegExp}
 */
const CONTAINER_CREDENTIALS_URI_PATTERN =
    /^(https?):\/\/(\[[0-9a-f.]*:[0-9a-f.]*:[0-9a-f:.]*\]|[a-z0-9._-]+)(?::([0-9]{1,5}))?([/?].*)?$/i;

/**
 * An IPv4 address in 127.0.0.0/8, each octet 0-255 without leading zeros.
 * @type {RegExp}
 */
const IPV4_LOOPBACK_PATTERN =
    /^127(?:\.(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])){3}$/;

/**
 * Default IAM role session name used when AWS_ROLE_SESSION_NAME is not set.
 * The default is applied here rather than in the entrypoint scripts because
 * variable assignments there cannot reach the nginx master process (the
 * scripts are executed by the base image entrypoint, not sourced). AWS
 * constrains RoleSessionName to 2-64 characters matching [\w+=,.@-].
 * @see {@link https://docs.aws.amazon.com/STS/latest/APIReference/API_AssumeRole.html | AssumeRole}
 * @type {string}
 */
const DEFAULT_ROLE_SESSION_NAME = 'nginx-s3-gateway';

/**
 * STS API version sent with the AssumeRole and AssumeRoleWithWebIdentity
 * calls.
 * @type {string}
 */
const STS_API_VERSION = '2011-06-15';

/**
 * The STS global endpoint, used when neither STS_ENDPOINT nor the regional
 * endpoint model selects a more specific one.
 * @see {@link https://docs.aws.amazon.com/general/latest/gr/sts.html | AWS STS endpoints}
 * @type {string}
 */
const STS_GLOBAL_ENDPOINT = 'https://sts.amazonaws.com';

/**
 * SigV4 credential-scope region for requests to the STS global endpoint, and
 * the last-resort signing region for a custom STS_ENDPOINT when neither
 * AWS_REGION nor S3_REGION is set.
 * @see {@link https://docs.aws.amazon.com/general/latest/gr/sts.html | AWS STS endpoints}
 * @type {string}
 */
const STS_DEFAULT_SIGNING_REGION = 'us-east-1';

/**
 * Maximum number of characters of an STS error response body retained in
 * thrown error messages, so that an unexpectedly large error document cannot
 * balloon the message; real STS error bodies are far smaller than this.
 * @type {number}
 */
const STS_ERROR_BODY_MAX_LENGTH = 1024;

/**
 * Offset to the expiration of credentials, when they should be considered expired and refreshed. The maximum
 * time here can be 5 minutes, the IMDS and ECS credentials endpoint will make sure that each returned set of credentials
 * is valid for at least another 5 minutes.
 *
 * To make sure we always refresh the credentials instead of retrieving the same again, keep credentials until 4:30 minutes
 * before they really expire.
 *
 * @type {number}
 */
const maxValidityOffsetMs = 4.5 * 60 * 1000;

/**
 * Key used for OSS temporary credential caching in the njs shared dictionary.
 * @type {string}
 */
const INSTANCE_CREDENTIAL_CACHE_KEY = 'instance_credentials';

/**
 * Name of the njs shared dictionary zone that caches OSS temporary
 * credentials. Must byte-match the zone declared in
 * oss/etc/nginx/conf.d/instance_credential_cache.conf.
 * @type {string}
 */
const INSTANCE_CREDENTIAL_CACHE_ZONE = 'instance_credential_cache';

/**
 * Name of the njs shared dictionary zone used as the single-flight sentinel
 * for credential refreshes (GH-591). Unlike INSTANCE_CREDENTIAL_CACHE_ZONE
 * this zone is declared WITH a timeout, so a crashed, hung, or failed
 * refresher's sentinel entry self-releases. Must byte-match the zone
 * declared for both flavors in
 * common/etc/nginx/conf.d/credential_refresh_lock.conf.
 *
 * Providers issue credentials valid for at least another 5 minutes while
 * maxValidityOffsetMs is 4.5 minutes, so a residual sentinel (held at most
 * for the zone timeout of 30s after a successful refresh) can never gate a
 * legitimately needed refresh. Revisit the zone timeout if
 * maxValidityOffsetMs is ever raised toward 5 minutes.
 * @type {string}
 */
const CREDENTIAL_REFRESH_LOCK_ZONE = 'credential_refresh_lock';

/**
 * The single key inserted into CREDENTIAL_REFRESH_LOCK_ZONE. Whichever
 * request atomically adds it is elected to walk the credential provider
 * ladder for the current refresh window.
 * @type {string}
 */
const CREDENTIAL_REFRESH_LOCK_KEY = 'credential_refresh_in_flight';

/**
 * Value stored under CREDENTIAL_REFRESH_LOCK_KEY. Only the key's presence
 * matters to the atomic add() election, but the zone's default type is
 * string, so some string must be written; tests reference this constant
 * rather than repeating the literal.
 * @type {string}
 */
const CREDENTIAL_REFRESH_LOCK_VALUE = '1';


/**
 * Get the current session token from either the instance profile credential
 * cache or environment variables.
 *
 * @param r {NginxHTTPRequest} HTTP request object (not used, but required for NGINX configuration)
 * @returns {string} current session token or empty string
 */
function sessionToken(r) {
    const credentials = readCredentials(r);
    /* The cache entry can expire between the auth_request credential check
       and this evaluation (the Plus keyval zone carries a timeout; the OSS
       shared dict deliberately does not, see
       oss/etc/nginx/conf.d/instance_credential_cache.conf), so tolerate a
       missing entry instead of crashing the request with a TypeError. */
    if (credentials === undefined) {
        return '';
    }
    if (credentials.sessionToken) {
        return credentials.sessionToken;
    }
    return '';
}

/**
 * Get the long-lived credentials that were configured statically, either in
 * the AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY / AWS_SESSION_TOKEN
 * environment variables or in the files named by their '_FILE' companions
 * (GH-67). If no static credentials are configured, then return undefined and
 * leave the caller to use one of the instance credential providers.
 *
 * @returns {Credentials|undefined} statically configured credentials or undefined
 * @private
 */
function _readStaticCredentials() {
    const accessKeyId = utils.readEnvVarOrFile('AWS_ACCESS_KEY_ID');
    const secretAccessKey = utils.readEnvVarOrFile('AWS_SECRET_ACCESS_KEY');

    if (!accessKeyId || !secretAccessKey) {
        return undefined;
    }

    const sessionToken = utils.readEnvVarOrFile('AWS_SESSION_TOKEN');

    return {
        accessKeyId: accessKeyId,
        secretAccessKey: secretAccessKey,
        sessionToken: sessionToken ? sessionToken : null,
        expiration: null
    };
}

/**
 * Reports whether the gateway is configured to obtain S3 credentials by
 * calling STS AssumeRole signed with the statically configured credentials
 * (GH-122). Active when AWS_ROLE_ARN holds a value, no web identity token
 * file is configured (web identity keeps precedence - on EKS both variables
 * are injected together, always with values), and static credentials exist
 * to sign the STS request with. Without static credentials the role ARN is
 * ignored and the instance credential providers apply as before.
 *
 * Both environment variables are tested by value, not presence: a
 * set-but-empty variable (e.g. a bare compose pass-through key of an unset
 * host variable) counts as unset, matching the entrypoint guards in
 * 00-check-for-required-env.sh - presence semantics here would silently
 * flip the gateway into a different credential mode than the one those
 * guards validated and the settings banner reported.
 *
 * @param staticCredentials {Credentials|undefined} result of a
 *        _readStaticCredentials() call the caller already made; omit to have
 *        the credentials read here
 * @returns {boolean} true when AssumeRole mode is active
 * @private
 */
function _isAssumeRoleMode(staticCredentials) {
    if (!process.env['AWS_ROLE_ARN']) {
        return false;
    }
    if (process.env['AWS_WEB_IDENTITY_TOKEN_FILE']) {
        return false;
    }
    if (staticCredentials === undefined) {
        staticCredentials = _readStaticCredentials();
    }
    return staticCredentials !== undefined;
}

/**
 * Get the instance profile credentials needed to authenticate against S3 from
 * a backend cache. If the credentials cannot be found, then return undefined.
 * @param r {NginxHTTPRequest} HTTP request object (not used, but required for NGINX configuration)
 * @returns {Credentials|undefined} AWS instance profile credentials or undefined
 */
function readCredentials(r) {
    /* In AssumeRole mode the static credentials only sign the STS call; S3
       requests must be signed with the assumed temporary credentials from
       the cache instead (GH-122). The credentials are read once and handed
       to the mode predicate so this per-request path does not repeat the
       environment (and, with _FILE variables, file) lookups. */
    const staticCredentials = _readStaticCredentials();
    if (staticCredentials !== undefined && !_isAssumeRoleMode(staticCredentials)) {
        return staticCredentials;
    }
    if ("variables" in r && r.variables.cache_instance_credentials_enabled == 1) {
        return _readCredentialsFromKeyValStore(r);
    } else {
        return _readCredentialsFromSharedDict(r);
    }
}

/**
 * Read credentials from the NGINX Keyval store. If it is not found, then
 * return undefined.
 *
 * @param r {NginxHTTPRequest} HTTP request object (not used, but required for NGINX configuration)
 * @returns {Credentials|undefined} AWS instance profile credentials or undefined
 * @private
 */
function _readCredentialsFromKeyValStore(r) {
    const cached = r.variables.instance_credential_json;

    if (!cached) {
        return undefined;
    }

    try {
        return JSON.parse(cached);
    } catch (e) {
        utils.debug_log(r, `Error parsing JSON value from r.variables.instance_credential_json: ${e}`);
        return undefined;
    }
}

/**
 * Read credentials from the OSS njs shared dictionary. If they are not found,
 * then return undefined.
 *
 * @param r {NginxHTTPRequest} HTTP request object (used for debug logging)
 * @returns {Credentials|undefined} AWS instance profile credentials or undefined
 * @private
 */
function _readCredentialsFromSharedDict(r) {
    const cached = _instanceCredentialSharedDict().get(INSTANCE_CREDENTIAL_CACHE_KEY);

    if (!cached) {
        return undefined;
    }

    try {
        return JSON.parse(cached);
    } catch (e) {
        utils.debug_log(r, `Error parsing JSON value from ngx.shared.${INSTANCE_CREDENTIAL_CACHE_ZONE}: ${e}`);
        return undefined;
    }
}

/**
 * Write the instance profile credentials to a caching backend.
 *
 * @param r {NginxHTTPRequest} HTTP request object (not used, but required for NGINX configuration)
 * @param credentials {Credentials} AWS instance profile credentials
 */
function writeCredentials(r, credentials) {
    /* Do not bother writing credentials if we are running in a mode where we
       do not need instance credentials. In AssumeRole mode the assumed
       temporary credentials must be cached even though static credentials
       are configured (GH-122). */
    const staticCredentials = _readStaticCredentials();
    if (staticCredentials !== undefined && !_isAssumeRoleMode(staticCredentials)) {
        return;
    }

    /* Guard against caching malformed credentials (such as an error response
       body that was mistakenly parsed as credentials) - field values are
       deliberately not logged so that secrets cannot leak into logs. */
    if (!credentials || !credentials.accessKeyId || !credentials.secretAccessKey) {
        throw 'Cannot write invalid credentials: missing accessKeyId or secretAccessKey';
    }

    if ("variables" in r && r.variables.cache_instance_credentials_enabled == 1) {
        _writeCredentialsToKeyValStore(r, credentials);
    } else {
        _writeCredentialsToSharedDict(credentials);
    }
}

/**
 * Write the instance profile credentials to the NGINX Keyval store.
 *
 * @param r {NginxHTTPRequest} HTTP request object (not used, but required for NGINX configuration)
 * @param credentials {{accessKeyId: (string), secretAccessKey: (string), sessionToken: (string), expiration: (string)}} AWS instance profile credentials
 * @private
 */
function _writeCredentialsToKeyValStore(r, credentials) {
    r.variables.instance_credential_json = JSON.stringify(credentials);
}

/**
 * Write the instance profile credentials to the OSS njs shared dictionary.
 *
 * @param credentials {Credentials} AWS instance profile credentials
 * @private
 */
function _writeCredentialsToSharedDict(credentials) {
    _instanceCredentialSharedDict().set(INSTANCE_CREDENTIAL_CACHE_KEY, JSON.stringify(credentials));
}

/**
 * Look up an njs shared dictionary zone, returning undefined when the njs
 * environment or the zone is absent (e.g. the njs CLI, or a custom NGINX
 * configuration missing the declaration). Callers choose their own failure
 * mode: _instanceCredentialSharedDict throws (the credential cache is
 * required), _tryAcquireCredentialRefreshLock fails open (the sentinel is
 * an optimization).
 *
 * @param zoneName {string} name of the js_shared_dict_zone to look up
 * @returns {NgxSharedDict|undefined} the shared dictionary, or undefined when unavailable
 * @private
 */
function _sharedDictOrUndefined(zoneName) {
    if (typeof ngx === 'undefined' || !("shared" in ngx) ||
        !(zoneName in ngx.shared)) {
        return undefined;
    }

    return ngx.shared[zoneName];
}

/**
 * Get the OSS shared dictionary used to cache temporary credentials.
 *
 * The OSS image configures this zone with js_shared_dict_zone. Keeping the
 * lookup behind a helper produces a clear failure when a custom NGINX config
 * omits that required zone instead of silently falling back to disk.
 *
 * @returns {NgxSharedDict} shared dictionary used for credential caching
 * @private
 */
function _instanceCredentialSharedDict() {
    const dict = _sharedDictOrUndefined(INSTANCE_CREDENTIAL_CACHE_ZONE);
    if (dict === undefined) {
        throw `NGINX shared dictionary ${INSTANCE_CREDENTIAL_CACHE_ZONE} is unavailable`;
    }

    return dict;
}

/**
 * Try to acquire the single-flight sentinel that elects one request to
 * refresh credentials inside the refresh margin while every other request
 * keeps serving the still-valid cached credentials (GH-591).
 *
 * The sentinel is an atomic shared-dictionary add(): it succeeds for exactly
 * one request per zone-timeout window across all workers. The entry is
 * deliberately never deleted - after a successful refresh the fresh
 * expiration keeps requests on the fast path anyway, and after a failed
 * refresh the zone timeout re-arms the next attempt at most once per window
 * while the cached credentials remain valid.
 *
 * Unlike _instanceCredentialSharedDict this fails OPEN (returns true) when
 * the zone is missing or add() throws: the sentinel is an optimization, and
 * failing closed would mean no request ever refreshes, turning a merely
 * missing zone into an outage at credential expiry. Failing open degrades to
 * the pre-GH-591 behavior of every request refreshing.
 *
 * @param r {NginxHTTPRequest} HTTP request object (used for debug logging)
 * @returns {boolean} true when this request must perform the refresh
 * @private
 */
function _tryAcquireCredentialRefreshLock(r) {
    const lockDict = _sharedDictOrUndefined(CREDENTIAL_REFRESH_LOCK_ZONE);
    if (lockDict === undefined) {
        utils.debug_log(r, `NGINX shared dictionary ${CREDENTIAL_REFRESH_LOCK_ZONE} is unavailable, refreshing without single-flight coordination`);
        return true;
    }
    try {
        /* No per-item timeout is passed: the zone-level timeout governs, and
           a per-item timeout would throw a TypeError on any zone declared
           without one (a hazard for custom configurations). The value must
           be a string - the zone's default type is string, and a number
           would throw a TypeError too. */
        return lockDict.add(CREDENTIAL_REFRESH_LOCK_KEY, CREDENTIAL_REFRESH_LOCK_VALUE);
    } catch (e) {
        /* SharedMemoryError (zone full) or any other failure: refresh
           anyway - the worst case is the pre-GH-591 herd. */
        utils.debug_log(r, `Could not acquire the credential refresh lock, refreshing anyway: ${e}`);
        return true;
    }
}

/**
 * Answer a failed credential fetch: when the cached credentials are still
 * valid at failure time (this request was elected refresher inside the
 * refresh margin) the request is served from the cache with a 200 - the
 * failure has already been logged by the caller and the sentinel zone
 * timeout re-arms the next refresh attempt - otherwise the failure surfaces
 * as a 500 exactly as on a cold start (GH-591). The deadline is re-checked
 * against a live clock here because a slow provider fetch (e.g. the IMDSv1
 * token-timeout fallback) can outlast the remaining validity when the
 * refresh started late in the margin, and serving credentials that expired
 * during the fetch would turn the 500 into an S3 signature failure.
 *
 * @param r {NginxHTTPRequest} HTTP request object
 * @param cachedValidUntilMs {number} epoch ms until which the cached credentials stay valid; 0 when none
 * @private
 */
function _returnCredentialFetchFailure(r, cachedValidUntilMs) {
    if (new Date().getTime() < cachedValidUntilMs) {
        utils.debug_log(r, 'Credential refresh failed; serving still-valid cached credentials');
        r.return(200);
        return;
    }
    r.return(500);
}

/**
 * Get the credentials needed to create AWS signatures in order to authenticate
 * to AWS service. If the gateway is being provided credentials via an instance
 * profile credential as provided over the metadata endpoint, this function will:
 * 1. Try to read the credentials from cache
 * 2. Determine if the credentials are stale
 * 3. If the cached credentials are missing or stale, it gets new credentials
 *    from the metadata endpoint.
 * 4. If new credentials were pulled, it writes the credentials back to the
 *    cache.
 *
 * If the gateway is not using instance profile credentials, then this function
 * quickly exits.
 *
 * @param r {NginxHTTPRequest} HTTP request object
 * @returns {Promise<void>}
 */
async function fetchCredentials(r) {
    /* If we are not using an AWS instance profile to set our credentials we
       exit quickly and don't write a credentials file. In AssumeRole mode
       the static credentials are only the input to the STS call, so the
       fetch-and-cache flow below still applies (GH-122). Both values are
       computed once here and reused by the provider ladder below. */
    const staticCredentials = _readStaticCredentials();
    const assumeRoleMode = _isAssumeRoleMode(staticCredentials);
    if (staticCredentials !== undefined && !assumeRoleMode) {
        r.return(200);
        return;
    }

    let current;

    try {
        current = readCredentials(r);
    } catch (e) {
        /* A failing credential cache turns every request into a 500, so
           surface it at error level rather than only under DEBUG (a custom
           NGINX configuration missing the cache zone lands here). */
        r.error(`Could not read credentials: ${e}`);
        r.return(500);
        return;
    }

    /* Millisecond deadline until which the cached credentials stay valid
       while the provider ladder below runs (0 when nothing valid is
       cached), so a failed refresh can be answered from the cache instead
       of surfacing a 500 for an outage the refresh margin exists to absorb
       (GH-591). A deadline rather than a boolean: the provider fetch can
       outlast the remaining validity, so usability must be re-checked at
       failure time. */
    let cachedValidUntilMs = 0;

    if (current) {
        // If AWS returns a Unix timestamp it will be in seconds, but in Date constructor we should provide timestamp in milliseconds
        // In some situations (including EC2 and Fargate) current.expiration will be an RFC 3339 string - see https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/iam-roles-for-amazon-ec2.html#instance-metadata-security-credentials
        const expireAtValue = typeof current.expiration == 'number' ?
            current.expiration * 1000 : current.expiration;
        const expireAtMs = new Date(expireAtValue).getTime();
        const refreshAtMs = expireAtMs - maxValidityOffsetMs;
        /* Use a live clock rather than NOW: NOW is stable per njs VM context
           for signature consistency, so it goes stale for expiry checks
           whenever module scope outlives a single request. */
        const nowMs = new Date().getTime();
        if (nowMs < refreshAtMs) {
            r.return(200);
            return;
        }
        /* Inside the refresh margin the cached credentials are still valid,
           so exactly one request needs to walk the provider ladder: the
           atomic sentinel elects it and every other request answers from
           the cache (GH-591). Unparseable expirations (both comparisons
           against NaN are false) and truly expired credentials skip the
           election and refresh unconditionally, exactly like a cold start -
           nothing valid is left to serve. */
        if (nowMs < expireAtMs) {
            if (!_tryAcquireCredentialRefreshLock(r)) {
                r.return(200);
                return;
            }
            cachedValidUntilMs = expireAtMs;
        }
    }

    let credentials;

    /* Both branches keep the 'requesting new ones' marker that the smoke
       tests grep for (see .claude/skills/smoke-test/references/regressions.md). */
    utils.debug_log(r, cachedValidUntilMs !== 0 ?
        'Cached credentials are within the refresh margin, requesting new ones' :
        'Cached credentials are expired or not present, requesting new ones');

    /* AssumeRole leads the ladder: it is the only provider reachable while
       static credentials are configured (matching the AWS SDKs, where
       environment credentials win), and _isAssumeRoleMode already yields to
       web identity when both are configured. */
    if (assumeRoleMode) {
        try {
            credentials = await _fetchAssumeRoleCredentials(r, staticCredentials);
        } catch (e) {
            /* A failing STS call turns every request into a 500 once no
               valid cached credentials remain (GH-591), so surface it at
               error level rather than only under DEBUG - the same contract
               as the cache read/write failures above and below. */
            r.error(`Could not assume role using static credentials: ${e}`);
            _returnCredentialFetchFailure(r, cachedValidUntilMs);
            return;
        }
    }
    else if (utils.areAllEnvVarsSet('AWS_CONTAINER_CREDENTIALS_RELATIVE_URI')) {
        const relative_uri = process.env['AWS_CONTAINER_CREDENTIALS_RELATIVE_URI'] || '';
        const uri = ECS_CREDENTIAL_BASE_URI + relative_uri;
        try {
            credentials = await _fetchEcsRoleCredentials(uri);
        } catch (e) {
            /* Same error-level contract as the AssumeRole and cache
               read/write failures: this either 500s the request or absorbs
               a refresh failure the operator must be able to see without
               DEBUG (GH-591). */
            r.error(`Could not load ECS task role credentials: ${e}`);
            _returnCredentialFetchFailure(r, cachedValidUntilMs);
            return;
        }
    }
    else if (utils.areAllEnvVarsSet('AWS_WEB_IDENTITY_TOKEN_FILE')) {
        try {
            credentials = await _fetchWebIdentityCredentials(r)
        } catch (e) {
            r.error(`Could not assume role using web identity: ${e}`);
            _returnCredentialFetchFailure(r, cachedValidUntilMs);
            return;
        }
    } 
    /* The container credential provider's full-URI form, which EKS Pod
       Identity uses: AWS_CONTAINER_CREDENTIALS_RELATIVE_URI wins when both
       are set, as in the AWS SDKs. The array form of areAllEnvVarsSet treats
       a set-but-empty value as unset.
       https://docs.aws.amazon.com/sdkref/latest/guide/feature-container-credentials.html */
    else if (utils.areAllEnvVarsSet(['AWS_CONTAINER_CREDENTIALS_FULL_URI']) ||
             utils.areAllEnvVarsSet('AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE')) {
        try {
            credentials = await _fetchContainerFullUriCredentials(r)
        } catch (e) {
            r.error(`Could not load container credentials: ${e}`);
            _returnCredentialFetchFailure(r, cachedValidUntilMs);
            return;
        }
    } else {
        try {
            credentials = await _fetchEC2RoleCredentials(r);
        } catch (e) {
            r.error(`Could not load EC2 task role credentials: ${e}`);
            _returnCredentialFetchFailure(r, cachedValidUntilMs);
            return;
        }
    }
    try {
        writeCredentials(r, credentials);
    } catch (e) {
        /* Cache write failures also 500 every request once no valid cached
           credentials remain (GH-591), so they too must be visible at the
           default error log level, not only under DEBUG. */
        r.error(`Could not write credentials: ${e}`);
        _returnCredentialFetchFailure(r, cachedValidUntilMs);
        return;
    }
    r.return(200);
}

/**
 * Throws when a credentials-endpoint response has a non-2xx status so that
 * error response bodies are never parsed as credentials.
 *
 * @param resp {Response} response object returned by ngx.fetch
 * @param endpointName {string} human-readable endpoint name for the error
 * @private
 */
function _checkResponseOk(resp, endpointName) {
    if (!resp.ok) {
        throw `${endpointName} response was not ok (status: ${resp.status}).`;
    }
}

/**
 * Get the credentials needed to generate AWS signatures from the ECS
 * (Elastic Container Service) metadata endpoint.
 *
 * @param credentialsUri {string} endpoint to get credentials from
 * @returns {Promise<Credentials>}
 * @private
 */
async function _fetchEcsRoleCredentials(credentialsUri) {
    const resp = await ngx.fetch(credentialsUri);
    _checkResponseOk(resp, 'ECS credentials endpoint');
    const creds = await resp.json();

    return {
        accessKeyId: creds.AccessKeyId,
        secretAccessKey: creds.SecretAccessKey,
        sessionToken: creds.Token,
        expiration: creds.Expiration,
    };
}

/**
 * Get the credentials needed to generate AWS signatures from the EC2
 * metadata endpoint.
 *
 * @param r {NginxHTTPRequest} HTTP request object
 * @returns {Promise<Credentials>}
 * @private
 */
async function _fetchEC2RoleCredentials(r) {
    /* Standard AWS SDK setting: when true, never fall back to IMDSv1 -
       credential retrieval fails closed when an IMDSv2 token cannot be
       obtained.
       See: https://docs.aws.amazon.com/sdkref/latest/guide/feature-imds-credentials.html */
    const imdsV1Disabled = utils.parseBoolean(
        process.env['AWS_EC2_METADATA_V1_DISABLED'] || 'false');
    let tokenResp = null;
    let imdsV1FallbackReason = null;
    try {
        tokenResp = await ngx.fetch(EC2_IMDS_TOKEN_ENDPOINT, {
            headers: {
                'x-aws-ec2-metadata-token-ttl-seconds': '21600',
            },
            method: 'PUT',
        });
    } catch (e) {
        /* A network error or timeout on the token request falls back to
           IMDSv1 below, matching AWS SDK behavior. This covers instances
           whose HttpPutResponseHopLimit is too low for the gateway's network
           position (e.g. running inside a container behind a bridge network),
           where the token response is dropped but IMDSv1 GETs succeed. */
        if (imdsV1Disabled) {
            throw `IMDSv2 token request failed (${e}) and IMDSv1 fallback ` +
                'is disabled by AWS_EC2_METADATA_V1_DISABLED.';
        }
        imdsV1FallbackReason = `the IMDSv2 token request failed (${e})`;
        utils.debug_log(r, `EC2 IMDS token request failed (${e}), falling back to IMDSv1`);
    }
    /* Fall back to IMDSv1 (no session token) when the IMDSv2 token request is
       rejected with 403/404/405, matching AWS SDK behavior with IMDSv1-only
       metadata services such as older metadata emulators. Other failure
       statuses (e.g. 429/5xx throttling on an IMDSv2-required instance) are
       fatal so that the root cause is surfaced instead of the misleading 401
       a token-less request would produce. */
    const headers = {};
    if (tokenResp) {
        if (tokenResp.ok) {
            headers['x-aws-ec2-metadata-token'] = await tokenResp.text();
        } else if (imdsV1Disabled) {
            throw `IMDS token endpoint response was not ok (status: ${tokenResp.status}) ` +
                'and IMDSv1 fallback is disabled by AWS_EC2_METADATA_V1_DISABLED.';
        } else if (tokenResp.status === 403 || tokenResp.status === 404 ||
                   tokenResp.status === 405) {
            imdsV1FallbackReason = `the IMDS token endpoint returned status ${tokenResp.status}`;
            utils.debug_log(r, `EC2 IMDS token endpoint returned status ${tokenResp.status}, falling back to IMDSv1`);
        } else {
            _checkResponseOk(tokenResp, 'IMDS token endpoint');
        }
    }
    let resp = await ngx.fetch(EC2_IMDS_SECURITY_CREDENTIALS_ENDPOINT, {
        headers: headers,
    });
    if (!resp.ok && imdsV1FallbackReason) {
        /* Without this attribution, an IMDSv2-required instance surfaces only
           the 401 from the token-less GET, hiding the token failure that
           caused the downgrade. */
        throw `Security credentials endpoint response was not ok (status: ${resp.status}) ` +
            `after falling back to IMDSv1 because ${imdsV1FallbackReason}; ` +
            'the instance may require IMDSv2.';
    }
    _checkResponseOk(resp, 'Security credentials endpoint');
    /* This _might_ get multiple possible roles in other scenarios, however,
       EC2 supports attaching one role only.It should therefore be safe to take
       the whole output, even given IMDS _might_ (?) be able to return multiple
       roles. */
    const credName = await resp.text();
    if (credName === "") {
        throw 'No credentials available for EC2 instance';
    }
    resp = await ngx.fetch(EC2_IMDS_SECURITY_CREDENTIALS_ENDPOINT + credName, {
        headers: headers,
    });
    _checkResponseOk(resp, 'EC2 role credentials endpoint');
    const creds = await resp.json();

    return {
        accessKeyId: creds.AccessKeyId,
        secretAccessKey: creds.SecretAccessKey,
        sessionToken: creds.Token,
        expiration: creds.Expiration,
    };
}

/**
 * Check a container credentials full URI and work out how to fetch it. The
 * URI must match CONTAINER_CREDENTIALS_URI_PATTERN, use a port from 1 to
 * 65535 if it names one, and contain only visible ASCII characters (no
 * whitespace, control or non-ASCII characters).
 * https is then allowed to any host. Plain http is allowed only to
 * 127.0.0.0/8, CONTAINER_CREDENTIALS_HTTP_ALLOWED_IPS or 'localhost', so the
 * authorization token and the returned credentials never cross the network
 * in clear text. CONTAINER_CREDENTIALS_ALLOW_ANY_HOST=true lifts the host
 * check, but not the URI checks, for local AWS emulators that serve container
 * credentials from their own address over http.
 *
 * A plain-http 'localhost' (the AWS IoT Greengrass token exchange service
 * hands out http://localhost:<port>/...) is fetched from 127.0.0.1 with the
 * original Host header, because the NGINX resolver would look the name up in
 * DNS. A fragment after the path or query is dropped, as HTTP clients do.
 *
 * @param uri {string} value of AWS_CONTAINER_CREDENTIALS_FULL_URI
 * @returns {{uri: string, host: (string|undefined)}} URL to fetch, and the Host header to send when it differs from that URL's host
 * @throws {Error} when the URI is malformed or the host is not allowed
 * @private
 */
function _resolveContainerCredentialsUri(uri) {
    const match = /[^\x21-\x7e]/.test(uri) ? null : CONTAINER_CREDENTIALS_URI_PATTERN.exec(uri);
    const port = match && match[3] !== undefined ? parseInt(match[3], 10) : null;
    if (!match || (port !== null && (port < 1 || port > 65535)) ||
        (match[2].charAt(0) === '[' && (match[4] || '').charAt(0) === '?')) {
        throw new Error('AWS_CONTAINER_CREDENTIALS_FULL_URI must be an http or https URL ' +
            'whose host is a DNS name or an IP address, with a port from 1 to 65535');
    }
    const scheme = match[1].toLowerCase();
    const host = match[2].replace(/^\[|\]$/g, '').toLowerCase();
    const portSuffix = port !== null ? `:${match[3]}` : '';
    const rest = (match[4] || '').split('#')[0];
    if (scheme === 'http' && host === 'localhost') {
        return {uri: `http://127.0.0.1${portSuffix}${rest}`, host: `${match[2]}${portSuffix}`};
    }
    const result = {uri: `${match[1]}://${match[2]}${portSuffix}${rest}`, host: undefined};
    if (scheme === 'https' ||
        utils.parseBoolean(process.env['CONTAINER_CREDENTIALS_ALLOW_ANY_HOST'])) {
        return result;
    }
    if (CONTAINER_CREDENTIALS_HTTP_ALLOWED_IPS.indexOf(host) !== -1 ||
        IPV4_LOOPBACK_PATTERN.test(host)) {
        return result;
    }
    throw new Error(`AWS_CONTAINER_CREDENTIALS_FULL_URI host ${host} is not allowed over http: ` +
        'use https, localhost, a 127.0.0.0/8 or [::1] loopback address, 169.254.170.2, ' +
        '169.254.170.23 or [fd00:ec2::23], or set CONTAINER_CREDENTIALS_ALLOW_ANY_HOST=true ' +
        'for a local emulator');
}

/**
 * Read the Authorization header value for the container credentials
 * endpoint: the contents of AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE, else
 * AWS_CONTAINER_AUTHORIZATION_TOKEN. A token containing CR or LF is rejected,
 * as botocore and the Go SDK do, because it would make an invalid header.
 *
 * @returns {string|undefined} token, or undefined when neither is set
 * @throws {Error} when the token contains CR or LF
 * @private
 */
function _readContainerAuthorizationToken() {
    let token;
    let source;
    /* The array form of areAllEnvVarsSet treats a set-but-empty value as
       unset, so an empty token file variable falls back to the plain token. */
    if (utils.areAllEnvVarsSet(['AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE'])) {
        /* Trim the token so a trailing newline in a hand-created token file does
           not produce an invalid Authorization header value. Only the ends are
           trimmed, so a token with inner spaces such as 'Basic abcd' is kept. */
        token = fs.readFileSync(process.env['AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE']).toString().trim();
        source = 'AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE';
    } else if (utils.areAllEnvVarsSet(['AWS_CONTAINER_AUTHORIZATION_TOKEN'])) {
        token = process.env['AWS_CONTAINER_AUTHORIZATION_TOKEN'];
        source = 'AWS_CONTAINER_AUTHORIZATION_TOKEN';
    } else {
        return undefined;
    }
    if (/[\r\n]/.test(token)) {
        throw new Error(`The token from ${source} must not contain CR or LF characters`);
    }
    return token;
}

/**
 * An RFC 3339 timestamp: date, 'T', time, optional fraction, then 'Z' or a
 * numeric offset.
 * @type {RegExp}
 */
const RFC3339_TIMESTAMP_PATTERN =
    /^([0-9]{4})-([0-9]{2})-([0-9]{2})[Tt]([0-9]{2}):([0-9]{2}):([0-9]{2})(\.[0-9]+)?(?:[Zz]|([+-])([0-9]{2}):([0-9]{2}))$/;

/**
 * Parse an RFC 3339 timestamp strictly. The field rules match the AWS SDK for
 * JavaScript's fromHttp container credentials parser, which accepts only 'Z'; a
 * numeric offset is accepted too, as the Java, Python and Go SDKs do. njs's
 * Date.parse is no substitute: it returns NaN for a numeric offset such as
 * '+00:00' and accepts out-of-range fields such as '2099-13-45T99:00:00Z'.
 *
 * @param value {string} timestamp to parse
 * @returns {number} milliseconds since the epoch, or NaN when the value is
 *     not a valid RFC 3339 timestamp
 * @private
 */
function _parseRfc3339Timestamp(value) {
    const match = RFC3339_TIMESTAMP_PATTERN.exec(value);
    if (!match) {
        return NaN;
    }
    const year = parseInt(match[1], 10);
    const month = parseInt(match[2], 10);
    const day = parseInt(match[3], 10);
    const hour = parseInt(match[4], 10);
    const minute = parseInt(match[5], 10);
    const second = parseInt(match[6], 10);
    if (month < 1 || month > 12) {
        return NaN;
    }
    /* Computed directly rather than with Date.UTC, which reads years 0-99
       as 1900-1999. */
    const isLeapYear = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
    const daysInMonth = [31, isLeapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
    if (day < 1 || day > daysInMonth ||
        hour > 23 || minute > 59 || second > 60) {
        return NaN;
    }
    let offsetMinutes = 0;
    if (match[8] !== undefined) {
        const offsetHours = parseInt(match[9], 10);
        const offsetMins = parseInt(match[10], 10);
        if (offsetHours > 23 || offsetMins > 59) {
            return NaN;
        }
        offsetMinutes = (offsetHours * 60 + offsetMins) * (match[8] === '-' ? -1 : 1);
    }
    const fractionMs = match[7] !== undefined ?
        Math.floor(parseFloat('0' + match[7]) * 1000) : 0;
    /* setUTCFullYear takes the year as given, so years 0-99 stay as they are. */
    const date = new Date(0);
    date.setUTCFullYear(year, month - 1, day);
    date.setUTCHours(hour, minute, second, fractionMs);
    return date.getTime() - offsetMinutes * 60000;
}

/**
 * Get the credentials needed to generate AWS signatures from the endpoint
 * named by AWS_CONTAINER_CREDENTIALS_FULL_URI, or from the EKS Pod Identity
 * Agent when it names none. The Authorization header comes from
 * AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE, else from
 * AWS_CONTAINER_AUTHORIZATION_TOKEN.
 *
 * @see {@link https://docs.aws.amazon.com/sdkref/latest/guide/feature-container-credentials.html | Container credential provider}
 * @returns {Promise<Credentials>}
 * @private
 */
async function _fetchContainerFullUriCredentials() {
    const target = _resolveContainerCredentialsUri(
        process.env['AWS_CONTAINER_CREDENTIALS_FULL_URI'] || EKS_POD_IDENTITY_AGENT_CREDENTIALS_ENDPOINT);
    const headers = {};
    if (target.host !== undefined) {
        headers['Host'] = target.host;
    }
    const token = _readContainerAuthorizationToken();
    if (token !== undefined && /\S/.test(token)) {
        headers['Authorization'] = token;
    }
    let resp = await ngx.fetch(target.uri, {
        headers: headers,
    });
    _checkResponseOk(resp, 'container credentials endpoint');
    const creds = await resp.json();
    /* The full URI can name any endpoint, so check the fields before the
       credentials are cached: an empty field, or one with whitespace or
       control characters, would fail every S3 request as an opaque 403, and
       an Expiration that does not parse would defeat the refresh check. The
       body is not included in the message, because a wrong-but-2xx response
       could still contain credential material. */
    const fields = ['AccessKeyId', 'SecretAccessKey', 'Token', 'Expiration'];
    for (let i = 0; i < fields.length; i++) {
        const value = creds ? creds[fields[i]] : undefined;
        if (typeof value !== 'string' || value === '') {
            throw `container credentials endpoint response is missing ${fields[i]}`;
        }
        if (/[^\x21-\x7e]/.test(value)) {
            throw `container credentials endpoint response has an invalid ${fields[i]}`;
        }
    }
    const expirationMs = _parseRfc3339Timestamp(creds.Expiration);
    if (isNaN(expirationMs)) {
        throw 'container credentials endpoint response has an invalid Expiration';
    }

    return {
        accessKeyId: creds.AccessKeyId,
        secretAccessKey: creds.SecretAccessKey,
        sessionToken: creds.Token,
        expiration: new Date(expirationMs).toISOString(),
    };
}
/**
 * Resolve the STS endpoint URL and the region used in the SigV4 credential
 * scope for signed requests to it: an explicit STS_ENDPOINT wins (signed
 * with AWS_REGION when set, else S3_REGION, else us-east-1); otherwise
 * AWS_STS_REGIONAL_ENDPOINTS='regional' derives the endpoint from AWS_REGION
 * (required in that mode); otherwise the global endpoint, whose credential
 * scope AWS requires to be us-east-1.
 *
 * S3_REGION participates in the custom-endpoint fallback because a custom
 * STS endpoint is usually a private (VPC) endpoint in the same region as the
 * bucket, and AWS rejects a signature whose scope region does not match the
 * endpoint's. S3-compatible stores generally do not enforce the scope
 * region, so any fallback works for them. AWS_REGION remains the explicit
 * override when the STS endpoint's region differs from the bucket's.
 *
 * On EKS, the ServiceAccount can be annotated with
 * 'eks.amazonaws.com/sts-regional-endpoints' to control the usage of
 * regional endpoints. We are using the same standard environment variable
 * here as the AWS SDK. This is with the exception of replacing the value
 * `legacy` with `global` to match what EKS sets the variable to.
 *
 * @see {@link https://docs.aws.amazon.com/sdkref/latest/guide/feature-sts-regionalized-endpoints.html | STS regionalized endpoints}
 * @see {@link https://docs.aws.amazon.com/eks/latest/userguide/configure-sts-endpoint.html | Configure the STS endpoint on EKS}
 * @see {@link https://docs.aws.amazon.com/general/latest/gr/sts.html | AWS STS endpoints}
 * @returns {{endpoint: string, region: string}} STS endpoint URL and signing region
 * @private
 */
function _getStsEndpoint() {
    const configuredRegion = process.env['AWS_REGION'];
    const endpoint = process.env['STS_ENDPOINT'];
    if (endpoint) {
        return {
            endpoint: endpoint,
            region: configuredRegion ? configuredRegion :
                (process.env['S3_REGION'] || STS_DEFAULT_SIGNING_REGION)
        };
    }
    const stsRegional = process.env['AWS_STS_REGIONAL_ENDPOINTS'] || 'global';
    if (stsRegional === 'regional') {
        /* STS regional endpoints can be derived from the region's name. */
        if (!configuredRegion) {
            throw 'Missing required AWS_REGION env variable';
        }
        return {
            endpoint: `https://sts.${configuredRegion}.amazonaws.com`,
            region: configuredRegion
        };
    }
    return {
        endpoint: STS_GLOBAL_ENDPOINT,
        region: STS_DEFAULT_SIGNING_REGION
    };
}

/**
 * Split an HTTP(S) endpoint URL into the host (hostname[:port], exactly as
 * it must appear in the signed Host header) and the URI-encoded absolute
 * path used in the canonical request ('/' when the URL has no path).
 *
 * @param endpoint {string} endpoint URL, e.g. https://sts.amazonaws.com
 * @returns {{host: string, path: string}} host and path components
 * @private
 */
function _parseStsEndpointUrl(endpoint) {
    const schemeSeparator = '://';
    const schemeEnd = endpoint.indexOf(schemeSeparator);
    const scheme = schemeEnd < 0 ? '' : endpoint.slice(0, schemeEnd).toLowerCase();
    if (scheme !== 'http' && scheme !== 'https') {
        throw `STS endpoint is not an absolute http(s) URL (${endpoint})`;
    }
    /* A query string or fragment cannot be represented in the canonical
       request this parser feeds (the query would be signed as part of the
       path, or worse, of the Host header when the URL has no path), so the
       signature would never verify. Reject the endpoint with a clear
       message instead of failing every AssumeRole call with an opaque
       SignatureDoesNotMatch. */
    if (endpoint.indexOf('?') >= 0 || endpoint.indexOf('#') >= 0) {
        throw `STS endpoint must not contain a query string or fragment (${endpoint})`;
    }
    const hostAndPath = endpoint.slice(schemeEnd + schemeSeparator.length);
    const pathStart = hostAndPath.indexOf('/');
    /* Both empty-host shapes must be rejected: 'https:///path' (pathStart
       of 0) and the bare 'https://' (empty remainder, e.g. a template
       interpolating an unset host variable). Otherwise the empty host is
       signed into the canonical request and every AssumeRole call fails
       with an opaque per-request fetch error instead of this clear
       configuration error. */
    if (pathStart === 0 || hostAndPath.length === 0) {
        throw `STS endpoint has an empty host (${endpoint})`;
    }
    if (pathStart < 0) {
        return { host: hostAndPath, path: '/' };
    }
    return {
        host: hostAndPath.slice(0, pathStart),
        path: hostAndPath.slice(pathStart)
    };
}

/**
 * Extract temporary credentials from an XML AssumeRoleResponse document.
 * XML is parsed rather than JSON because XML is what STS returns by default
 * and the only format S3-compatible stores implement.
 *
 * @see {@link https://docs.aws.amazon.com/STS/latest/APIReference/API_AssumeRole.html | AssumeRole}
 * @param responseBody {string} XML response body from the STS endpoint
 * @returns {Credentials} temporary credentials of the assumed role session
 * @private
 */
function _parseAssumeRoleResponse(responseBody) {
    let doc;
    try {
        doc = mod_xml.parse(responseBody);
    } catch (e) {
        throw `Unable to parse STS AssumeRole response as XML: ${e}`;
    }

    const response = doc.AssumeRoleResponse;
    const result = response ? response.AssumeRoleResult : undefined;
    const credentials = result ? result.Credentials : undefined;
    /* Validate the element text, not the elements: an empty element
       (<SessionToken/>) is a truthy XMLNode whose $text is '', and an empty
       credential field would be cached and then fail every S3 request as an
       opaque 403 (or, for Expiration, parse as NaN and defeat the refresh
       check entirely). */
    const accessKeyId = credentials && credentials.AccessKeyId ?
        credentials.AccessKeyId.$text : undefined;
    const secretAccessKey = credentials && credentials.SecretAccessKey ?
        credentials.SecretAccessKey.$text : undefined;
    const sessionToken = credentials && credentials.SessionToken ?
        credentials.SessionToken.$text : undefined;
    const expiration = credentials && credentials.Expiration ?
        credentials.Expiration.$text : undefined;
    if (!accessKeyId || !secretAccessKey || !sessionToken || !expiration) {
        /* The body is deliberately not included in the message: a
           wrong-but-2xx response could still contain credential material. */
        throw 'STS AssumeRole response is missing the ' +
            'AssumeRoleResponse/AssumeRoleResult/Credentials elements';
    }

    return {
        accessKeyId: accessKeyId,
        secretAccessKey: secretAccessKey,
        sessionToken: sessionToken,
        expiration: expiration,
    };
}

/**
 * Get temporary credentials by calling AssumeRole on the STS endpoint,
 * authenticating with the statically configured credentials (GH-122).
 * Unlike AssumeRoleWithWebIdentity this call must be SigV4-signed, and it is
 * sent the way the AWS SDKs send it - a form-encoded POST - because
 * S3-compatible stores only implement that form.
 *
 * @see {@link https://docs.aws.amazon.com/STS/latest/APIReference/API_AssumeRole.html | AssumeRole}
 * @param r {NginxHTTPRequest} HTTP request object (used only for debug logging)
 * @param sourceCredentials {Credentials} statically configured credentials
 *        that sign the AssumeRole call (already read by fetchCredentials)
 * @returns {Promise<Credentials>}
 * @private
 */
async function _fetchAssumeRoleCredentials(r, sourceCredentials) {
    const arn = process.env['AWS_ROLE_ARN'];
    const sessionName = process.env['AWS_ROLE_SESSION_NAME'] || DEFAULT_ROLE_SESSION_NAME;
    const sts = _getStsEndpoint();
    const url = _parseStsEndpointUrl(sts.endpoint);

    /* Percent-encode the values - role ARNs contain ':' and '/', and IAM
       role session names may legally contain '+' and '='. The parameters
       must stay sorted by name: the signature covers the exact body bytes. */
    const body = 'Action=AssumeRole' +
        `&RoleArn=${encodeURIComponent(arn)}` +
        `&RoleSessionName=${encodeURIComponent(sessionName)}` +
        `&Version=${STS_API_VERSION}`;

    /* A fresh timestamp rather than utils.Now(): that constant is frozen per
       njs VM context for S3 signature stability, and a stale timestamp here
       would drift outside the SigV4 clock-skew window and be rejected. */
    const signed = awssig4.signRequestV4(r, new Date(), sts.region, 'sts',
        'POST', url.path, '', url.host, body, sourceCredentials);

    const headers = {
        'Authorization': signed.authHeader,
        'Content-Type': 'application/x-www-form-urlencoded',
        'X-Amz-Content-Sha256': signed.payloadHash,
        'X-Amz-Date': signed.amzDatetime
    };
    /* Statically configured temporary source credentials (role chaining)
       carry a session token, which is a signed header and must be sent. */
    if (sourceCredentials.sessionToken) {
        headers['X-Amz-Security-Token'] = sourceCredentials.sessionToken;
    }

    utils.debug_log(r, `Fetching credentials via STS AssumeRole from ${sts.endpoint}`);

    const response = await ngx.fetch(sts.endpoint, {
        body: body,
        headers: headers,
        method: 'POST',
    });
    if (!response.ok) {
        throw await _stsErrorFromResponse('STS AssumeRole', response);
    }

    return _parseAssumeRoleResponse(await response.text());
}

/**
 * Build the error message thrown for a non-2xx STS response, capping the
 * amount of the error body kept so that an unexpectedly large error document
 * cannot balloon the thrown message; real STS error bodies are far smaller
 * than STS_ERROR_BODY_MAX_LENGTH. Shared by both STS fetchers so the cap and
 * the message shape cannot drift apart.
 *
 * @param label {string} human-readable name of the call that failed
 * @param response {Response} non-2xx response object returned by ngx.fetch
 * @returns {Promise<string>} error message ready to be thrown
 * @private
 */
async function _stsErrorFromResponse(label, response) {
    const errorBody = (await response.text()).slice(0, STS_ERROR_BODY_MAX_LENGTH);
    return `${label} response was not ok (status: ${response.status}, body: ${errorBody}).`;
}

/**
 * Get the credentials by assuming calling AssumeRoleWithWebIdentity with the environment variable
 * values ROLE_ARN, AWS_WEB_IDENTITY_TOKEN_FILE and AWS_ROLE_SESSION_NAME
 *
 * @returns {Promise<Credentials>}
 * @private
 */
async function _fetchWebIdentityCredentials(r) {
    const arn = process.env['AWS_ROLE_ARN'];
    const name = process.env['AWS_ROLE_SESSION_NAME'] || DEFAULT_ROLE_SESSION_NAME;
    const sts_endpoint = _getStsEndpoint().endpoint;

    /* Trim the token so a trailing newline in a hand-created token file is
       not percent-encoded into the token value (STS would reject it); JWTs
       and OAuth tokens never contain leading or trailing whitespace. */
    const token = fs.readFileSync(process.env['AWS_WEB_IDENTITY_TOKEN_FILE']).toString().trim();

    /* Percent-encode the values - IAM role session names may legally contain
       '+' and '=', and web identity tokens that are not base64url-encoded
       JWTs (e.g. OAuth access tokens) may contain characters that corrupt
       query-string parsing when left unencoded. */
    const params = `Version=${STS_API_VERSION}&Action=AssumeRoleWithWebIdentity&RoleArn=${encodeURIComponent(arn)}&RoleSessionName=${encodeURIComponent(name)}&WebIdentityToken=${encodeURIComponent(token)}`;

    const response = await ngx.fetch(sts_endpoint + "?" + params, {
        headers: {
            "Accept": "application/json"
        },
        method: 'GET',
    });
    if (!response.ok) {
        throw await _stsErrorFromResponse('STS endpoint', response);
    }

    const resp = await response.json();
    const creds = resp.AssumeRoleWithWebIdentityResponse.AssumeRoleWithWebIdentityResult.Credentials;

    return {
        accessKeyId: creds.AccessKeyId,
        secretAccessKey: creds.SecretAccessKey,
        sessionToken: creds.SessionToken,
        expiration: creds.Expiration,
    };
}

/**
 * Get the timestamp used across functions in order for there to be no
 * variations in signatures.
 *
 * Delegates to utils.Now() - the constant moved there so that awssig4.js can
 * read it without importing this module (njs cannot resolve circular
 * imports). The export stays because removing an exported key is a breaking
 * change for custom configurations.
 *
 * @returns {Date} signature-stable timestamp for the current VM context
 */
function Now() {
    return utils.Now();
}

export default {
    CREDENTIAL_REFRESH_LOCK_KEY,
    CREDENTIAL_REFRESH_LOCK_VALUE,
    INSTANCE_CREDENTIAL_CACHE_KEY,
    Now,
    fetchCredentials,
    readCredentials,
    sessionToken,
    writeCredentials,
    // These functions do not need to be exposed, but they are exposed so that
    // unit tests can run against them.
    _isAssumeRoleMode,
    _getStsEndpoint,
    _parseAssumeRoleResponse,
    _parseStsEndpointUrl,
    _readStaticCredentials,
    _returnCredentialFetchFailure,
    _tryAcquireCredentialRefreshLock,
    _resolveContainerCredentialsUri,
    _parseRfc3339Timestamp
}
