#!env njs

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

import awscred from "include/awscredentials.js";
import utils from "include/utils.js";
import credentialCacheMock from "./credential_cache_mock.js";
import fs from "fs";
import mod_crypto from "crypto";

globalThis.ngx = {};

/**
 * Mock credentials payload in the shape returned by the ECS and EC2 IMDS
 * credentials endpoints.
 */
const MOCK_AWS_CREDS_RESPONSE = {
    AccessKeyId: 'AN_ACCESS_KEY_ID',
    Expiration: '2017-05-17T15:09:54Z',
    RoleArn: 'TASK_ROLE_ARN',
    SecretAccessKey: 'A_SECRET_ACCESS_KEY',
    Token: 'A_SECURITY_TOKEN',
};

const IMDS_TOKEN_URL = 'http://169.254.169.254/latest/api/token';
const IMDS_SECURITY_CREDS_URL = 'http://169.254.169.254/latest/meta-data/iam/security-credentials/';

/**
 * Mock STS endpoint used by the AssumeRole tests. Never fetched for real -
 * the tests replace ngx.fetch.
 */
const MOCK_STS_ENDPOINT = 'https://sts.unit-test.example.com';

/**
 * Role ARN used by the AssumeRole tests.
 */
const MOCK_ROLE_ARN = 'arn:aws:iam::000000000000:role/unit-test';

/**
 * Mock XML response in the shape STS returns for AssumeRole (element order
 * matches a real response, where Expiration precedes SecretAccessKey). The
 * credential values are distinct from the static unit_test credentials so
 * the assertions can prove which set ended up cached.
 */
const MOCK_ASSUME_ROLE_XML_RESPONSE =
    '<AssumeRoleResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/">' +
    '<AssumeRoleResult><Credentials>' +
    '<AccessKeyId>STS_ACCESS_KEY_ID</AccessKeyId>' +
    '<Expiration>2100-01-01T00:00:00Z</Expiration>' +
    '<SecretAccessKey>STS_SECRET_ACCESS_KEY</SecretAccessKey>' +
    '<SessionToken>STS_SESSION_TOKEN</SessionToken>' +
    '</Credentials></AssumeRoleResult></AssumeRoleResponse>';

/**
 * Relative URI assigned to AWS_CONTAINER_CREDENTIALS_RELATIVE_URI by tests
 * exercising the ECS credential provider path.
 */
const ECS_CREDS_RELATIVE_URI = '/example';

/**
 * Full ECS credentials endpoint URL the module is expected to fetch: the
 * fixed ECS credential base joined with the relative URI above.
 */
const ECS_CREDS_URL = `http://169.254.170.2${ECS_CREDS_RELATIVE_URI}`;

/**
 * URL assigned to AWS_CONTAINER_CREDENTIALS_FULL_URI by tests exercising the
 * full-URI form of the container credential provider. A loopback address, so
 * the plain-http host check allows it, and deliberately not the EKS Pod
 * Identity Agent address, so a test fails if that default is used.
 */
const CONTAINER_CREDS_FULL_URI = 'http://127.0.0.1:8080/v2/credentials/example';

/**
 * A full URI on a private network address, like the ones local AWS emulators
 * hand out. The AWS SDKs and the gateway refuse it over plain http unless
 * CONTAINER_CREDENTIALS_ALLOW_ANY_HOST is true.
 */
const CONTAINER_CREDS_EMULATOR_URI = 'http://172.18.0.2:4566/v2/credentials/example';

/**
 * Key used by awscredentials.js for the OSS shared-dictionary cache.
 */
const INSTANCE_CREDENTIAL_CACHE_KEY = credentialCacheMock.INSTANCE_CREDENTIAL_CACHE_KEY;

/**
 * Key used by awscredentials.js for the single-flight refresh sentinel (GH-591).
 */
const CREDENTIAL_REFRESH_LOCK_KEY = credentialCacheMock.CREDENTIAL_REFRESH_LOCK_KEY;

/**
 * Value awscredentials.js stores under the sentinel key (GH-591).
 */
const CREDENTIAL_REFRESH_LOCK_VALUE = credentialCacheMock.CREDENTIAL_REFRESH_LOCK_VALUE;

const resetSharedCredentialCache = credentialCacheMock.resetSharedCredentialCache;

/**
 * Deletes every provider-selection env var so that each test opts into
 * exactly one credential provider path.
 */
function clearProviderEnv() {
    resetSharedCredentialCache();
    delete process.env['AWS_ACCESS_KEY_ID'];
    delete process.env['AWS_CONTAINER_CREDENTIALS_RELATIVE_URI'];
    delete process.env['AWS_WEB_IDENTITY_TOKEN_FILE'];
    delete process.env['AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE'];
    delete process.env['AWS_CONTAINER_CREDENTIALS_FULL_URI'];
    delete process.env['AWS_CONTAINER_AUTHORIZATION_TOKEN'];
    delete process.env['CONTAINER_CREDENTIALS_ALLOW_ANY_HOST'];
    delete process.env['AWS_ROLE_ARN'];
}

/**
 * Builds a unique temp file path. The prefix must be unique per test so that
 * a same-millisecond run cannot collide with a file created by another test.
 */
function tempFilePath(prefix, extension) {
    const tempDir = process.env['TMPDIR'] ? process.env['TMPDIR'] : '/tmp';
    const uniqId = `${new Date().getTime()}-${Math.floor(Math.random()*101)}`;
    return `${tempDir}/${prefix}-${uniqId}${extension}`;
}

/**
 * Restores an env var to a previously saved value. Deletes the variable when
 * the saved value is undefined - assigning undefined would re-create the key
 * with an undefined value, which breaks 'in'-based presence checks.
 */
function restoreEnv(name, value) {
    if (value === undefined) {
        delete process.env[name];
    } else {
        process.env[name] = value;
    }
}

function removeIfExists(path) {
    if (fs.statSync(path, {throwIfNoEntry: false})) {
        fs.unlinkSync(path);
    }
}

/**
 * Builds a request stub whose return() throws unless the handler reports 200.
 */
function makeExpect200Request() {
    return {
        log: function(msg) {
            console.log(msg);
        },
        error: function(msg) {
            console.log(msg);
        },
        return: function(code) {
            if (code !== 200) {
                throw 'Expected 200 status code, got: ' + code;
            }
        },
    };
}

/**
 * Builds a request stub that records the status code passed to return() on
 * the supplied state object as state.returnedCode.
 */
function makeRecordingRequest(state) {
    return {
        log: function(msg) {
            console.log(msg);
        },
        error: function(msg) {
            console.log(msg);
        },
        return: function(code) {
            state.returnedCode = code;
        },
    };
}

/**
 * Builds the distinctive cached-credential object carrying the given
 * expiration, so assertions can prove whether the cached or a freshly
 * fetched set won. Single source of truth for the A_CACHED_* sentinel
 * values across the shared-dict and keyval seeding paths.
 */
function makeCachedCredentials(expiration) {
    return {
        accessKeyId: 'A_CACHED_ACCESS_KEY_ID',
        secretAccessKey: 'A_CACHED_SECRET_ACCESS_KEY',
        sessionToken: 'A_CACHED_SECURITY_TOKEN',
        expiration: expiration,
    };
}

/**
 * Seeds the OSS shared-dict credential cache with the distinctive
 * credentials from makeCachedCredentials.
 */
function seedCachedCredentials(expiration) {
    globalThis.ngx.shared.instance_credential_cache.set(INSTANCE_CREDENTIAL_CACHE_KEY,
        JSON.stringify(makeCachedCredentials(expiration)));
}

/**
 * Installs an ngx.fetch stub that resolves every request with the given
 * response object and records the last fetched URL as state.fetchedUrl
 * (null when no fetch happened). Recording instead of throwing keeps stub
 * failures from being swallowed by fetchCredentials' try/catch.
 */
function installFetchStub(state, response) {
    state.fetchedUrl = null;
    globalThis.ngx.fetch = function (url) {
        state.fetchedUrl = url;

        return Promise.resolve(response);
    };
}

/**
 * Installs a recording ngx.fetch stub that resolves with the standard mock
 * ECS credentials payload.
 */
function installRecordingFetch(state) {
    installFetchStub(state, {
        ok: true,
        json: function () {
            return Promise.resolve(MOCK_AWS_CREDS_RESPONSE);
        }
    });
}

/**
 * Installs a recording ngx.fetch stub that fails every request with a 503.
 */
function installFailingFetch(state) {
    installFetchStub(state, {
        ok: false,
        status: 503,
        json: function () {
            return Promise.resolve({
                message: 'Service Unavailable',
            });
        }
    });
}


function testReadCredentialsWithAccessSecretKeyAndSessionTokenSet() {
    printHeader('testReadCredentialsWithAccessSecretKeyAndSessionTokenSet');
    let r = {};
    process.env['AWS_ACCESS_KEY_ID'] = 'SOME_ACCESS_KEY';
    process.env['AWS_SECRET_ACCESS_KEY'] = 'SOME_SECRET_KEY';
    if ('AWS_SESSION_TOKEN' in process.env) {
        process.env['AWS_SESSION_TOKEN'] = 'SOME_SESSION_TOKEN';
    }

    try {
        var credentials = awscred.readCredentials(r);
        if (credentials.accessKeyId !== process.env['AWS_ACCESS_KEY_ID']) {
            throw 'static credentials do not match returned value [accessKeyId]';
        }
        if (credentials.secretAccessKey !== process.env['AWS_SECRET_ACCESS_KEY']) {
            throw 'static credentials do not match returned value [secretAccessKey]';
        }
        if ('AWS_SESSION_TOKEN' in process.env) {
            if (credentials.sessionToken !== process.env['AWS_SESSION_TOKEN']) {
                throw 'static credentials do not match returned value [sessionToken]';
            }
        } else {
            if (credentials.sessionToken !== null) {
                throw 'static credentials do not match returned value [sessionToken]';
            }
        }
        if (credentials.expiration !== null) {
            throw 'static credentials do not match returned value [expiration]';
        }

    } finally {
        delete process.env.AWS_ACCESS_KEY_ID;
        delete process.env.AWS_SECRET_ACCESS_KEY;
        if ('AWS_SESSION_TOKEN' in process.env) {
            delete process.env.AWS_SESSION_TOKEN;
        }
    }
}

function testReadCredentialsFromFiles() {
    printHeader('testReadCredentialsFromFiles');

    const accessKeyIdPath = tempFilePath('access-key-id', '');
    const secretAccessKeyPath = tempFilePath('secret-access-key', '');
    const sessionTokenPath = tempFilePath('session-token', '');

    const savedAccessKeyId = process.env['AWS_ACCESS_KEY_ID'];
    const savedSecretAccessKey = process.env['AWS_SECRET_ACCESS_KEY'];
    const savedSessionToken = process.env['AWS_SESSION_TOKEN'];

    /* The trailing newlines are deliberate: a secret file written by an editor
       or by `echo` ends in one, and a credential carrying it would invalidate
       every signature the gateway produces. */
    fs.writeFileSync(accessKeyIdPath, 'FILE_ACCESS_KEY\n');
    fs.writeFileSync(secretAccessKeyPath, 'FILE_SECRET_KEY\n');
    fs.writeFileSync(sessionTokenPath, 'FILE_SESSION_TOKEN\n');

    delete process.env['AWS_ACCESS_KEY_ID'];
    delete process.env['AWS_SECRET_ACCESS_KEY'];
    delete process.env['AWS_SESSION_TOKEN'];
    process.env['AWS_ACCESS_KEY_ID_FILE'] = accessKeyIdPath;
    process.env['AWS_SECRET_ACCESS_KEY_FILE'] = secretAccessKeyPath;
    process.env['AWS_SESSION_TOKEN_FILE'] = sessionTokenPath;
    utils.resetEnvVarFileCache();

    try {
        const credentials = awscred.readCredentials({});
        if (credentials.accessKeyId !== 'FILE_ACCESS_KEY') {
            throw `file credentials do not match returned value [accessKeyId]\nActual:   [${credentials.accessKeyId}]\nExpected: [FILE_ACCESS_KEY]`;
        }
        if (credentials.secretAccessKey !== 'FILE_SECRET_KEY') {
            throw `file credentials do not match returned value [secretAccessKey]\nActual:   [${credentials.secretAccessKey}]\nExpected: [FILE_SECRET_KEY]`;
        }
        if (credentials.sessionToken !== 'FILE_SESSION_TOKEN') {
            throw `file credentials do not match returned value [sessionToken]\nActual:   [${credentials.sessionToken}]\nExpected: [FILE_SESSION_TOKEN]`;
        }
        if (credentials.expiration !== null) {
            throw 'file credentials do not match returned value [expiration]';
        }
    } finally {
        delete process.env['AWS_ACCESS_KEY_ID_FILE'];
        delete process.env['AWS_SECRET_ACCESS_KEY_FILE'];
        delete process.env['AWS_SESSION_TOKEN_FILE'];
        restoreEnv('AWS_ACCESS_KEY_ID', savedAccessKeyId);
        restoreEnv('AWS_SECRET_ACCESS_KEY', savedSecretAccessKey);
        restoreEnv('AWS_SESSION_TOKEN', savedSessionToken);
        utils.resetEnvVarFileCache();
        removeIfExists(accessKeyIdPath);
        removeIfExists(secretAccessKeyPath);
        removeIfExists(sessionTokenPath);
    }
}

function testReadCredentialsWithoutSessionTokenFile() {
    printHeader('testReadCredentialsWithoutSessionTokenFile');

    const accessKeyIdPath = tempFilePath('access-key-id', '');
    const secretAccessKeyPath = tempFilePath('secret-access-key', '');

    const savedAccessKeyId = process.env['AWS_ACCESS_KEY_ID'];
    const savedSecretAccessKey = process.env['AWS_SECRET_ACCESS_KEY'];
    const savedSessionToken = process.env['AWS_SESSION_TOKEN'];

    fs.writeFileSync(accessKeyIdPath, 'FILE_ACCESS_KEY');
    fs.writeFileSync(secretAccessKeyPath, 'FILE_SECRET_KEY');

    delete process.env['AWS_ACCESS_KEY_ID'];
    delete process.env['AWS_SECRET_ACCESS_KEY'];
    delete process.env['AWS_SESSION_TOKEN'];
    process.env['AWS_ACCESS_KEY_ID_FILE'] = accessKeyIdPath;
    process.env['AWS_SECRET_ACCESS_KEY_FILE'] = secretAccessKeyPath;
    utils.resetEnvVarFileCache();

    try {
        const credentials = awscred.readCredentials({});
        if (credentials.sessionToken !== null) {
            throw `session token absent from the configuration did not read as null\nActual:   [${credentials.sessionToken}]`;
        }
    } finally {
        delete process.env['AWS_ACCESS_KEY_ID_FILE'];
        delete process.env['AWS_SECRET_ACCESS_KEY_FILE'];
        restoreEnv('AWS_ACCESS_KEY_ID', savedAccessKeyId);
        restoreEnv('AWS_SECRET_ACCESS_KEY', savedSecretAccessKey);
        restoreEnv('AWS_SESSION_TOKEN', savedSessionToken);
        utils.resetEnvVarFileCache();
        removeIfExists(accessKeyIdPath);
        removeIfExists(secretAccessKeyPath);
    }
}

function testReadCredentialsPrefersEnvVarOverFile() {
    printHeader('testReadCredentialsPrefersEnvVarOverFile');

    const accessKeyIdPath = tempFilePath('access-key-id', '');

    const savedAccessKeyId = process.env['AWS_ACCESS_KEY_ID'];
    const savedSecretAccessKey = process.env['AWS_SECRET_ACCESS_KEY'];

    fs.writeFileSync(accessKeyIdPath, 'FILE_ACCESS_KEY');

    process.env['AWS_ACCESS_KEY_ID'] = 'ENV_ACCESS_KEY';
    process.env['AWS_SECRET_ACCESS_KEY'] = 'ENV_SECRET_KEY';
    process.env['AWS_ACCESS_KEY_ID_FILE'] = accessKeyIdPath;
    utils.resetEnvVarFileCache();

    try {
        const credentials = awscred.readCredentials({});
        if (credentials.accessKeyId !== 'ENV_ACCESS_KEY') {
            throw `file value did not lose to the environment variable\nActual:   [${credentials.accessKeyId}]\nExpected: [ENV_ACCESS_KEY]`;
        }
    } finally {
        delete process.env['AWS_ACCESS_KEY_ID_FILE'];
        restoreEnv('AWS_ACCESS_KEY_ID', savedAccessKeyId);
        restoreEnv('AWS_SECRET_ACCESS_KEY', savedSecretAccessKey);
        utils.resetEnvVarFileCache();
        removeIfExists(accessKeyIdPath);
    }
}

function testReadAndWriteCredentialsFromSharedDict() {
    printHeader('testReadAndWriteCredentialsFromSharedDict');
    let r = {
        variables: {
            cache_instance_credentials_enabled: 0
        }
    };

    resetSharedCredentialCache();
    var expectedCredentials = {
        accessKeyId: 'A',
        secretAccessKey: 'B',
        sessionToken: 'C',
        expiration: '2022-02-15T04:49:08Z'
    };
    awscred.writeCredentials(r, expectedCredentials);

    var credentials = awscred.readCredentials(r);
    if (credentials.accessKeyId !== expectedCredentials.accessKeyId) {
        throw 'JSON test data does not match credentials [accessKeyId]';
    }
    if (credentials.secretAccessKey !== expectedCredentials.secretAccessKey) {
        throw 'JSON test data does not match credentials [secretAccessKey]';
    }
    if (credentials.sessionToken !== expectedCredentials.sessionToken) {
        throw 'JSON test data does not match credentials [sessionToken]';
    }
    if (credentials.expiration !== expectedCredentials.expiration) {
        throw 'JSON test data does not match credentials [expiration]';
    }
}

function testReadCredentialsFromEmptySharedDict() {
    printHeader('testReadCredentialsFromEmptySharedDict');
    let r = {
        variables: {
            cache_instance_credentials_enabled: 0
        }
    };

    resetSharedCredentialCache();
    var credentials = awscred.readCredentials(r);
    if (credentials !== undefined) {
        throw 'Credentials returned when shared credential cache should be empty';
    }
}

function testReadCredentialsFromMalformedSharedDict() {
    printHeader('testReadCredentialsFromMalformedSharedDict');
    let r = {
        variables: {
            cache_instance_credentials_enabled: 0
        }
    };

    r.log = function(msg) {
        console.log(msg);
    };

    resetSharedCredentialCache();
    globalThis.ngx.shared.instance_credential_cache.set(INSTANCE_CREDENTIAL_CACHE_KEY, '{');
    var credentials = awscred.readCredentials(r);
    if (credentials !== undefined) {
        throw 'Malformed shared credential cache value must be ignored';
    }
}

function testReadAndWriteCredentialsFromKeyValStore() {
    printHeader('testReadAndWriteCredentialsFromKeyValStore');

    let accessKeyId = process.env['AWS_ACCESS_KEY_ID'];
    let secretKey = process.env['AWS_SECRET_ACCESS_KEY'];
    let sessionToken = process.env['AWS_SESSION_TOKEN'];
    delete process.env.AWS_ACCESS_KEY_ID;
    delete process.env.AWS_SECRET_ACCESS_KEY;
    delete process.env.AWS_SESSION_TOKEN;
    try {
        let r = {
            variables: {
                cache_instance_credentials_enabled: 1,
                instance_credential_json: null
            }
        };
        let expectedCredentials = {
            accessKeyId: 'AN_ACCESS_KEY_ID',
            secretAccessKey: 'A_SECRET_ACCESS_KEY',
            sessionToken: 'A_SECURITY_TOKEN',
            expiration: '2017-05-17T15:09:54Z',
        };

        awscred.writeCredentials(r, expectedCredentials);
        let credentials = JSON.stringify(awscred.readCredentials(r));
        let expectedJson = JSON.stringify(expectedCredentials);

        if (credentials !== expectedJson) {
            console.log(`EXPECTED:\n${expectedJson}\nACTUAL:\n${credentials}`);
            throw 'Credentials do not match expected value';
        }
    } finally {
        restoreEnv('AWS_ACCESS_KEY_ID', accessKeyId);
        restoreEnv('AWS_SECRET_ACCESS_KEY', secretKey);
        restoreEnv('AWS_SESSION_TOKEN', sessionToken);
    }
}

async function testFetchCredentialsRefreshesExpiredCache() {
    printHeader('testFetchCredentialsRefreshesExpiredCache');
    clearProviderEnv();
    var recordedUrl = null;
    process.env['AWS_CONTAINER_CREDENTIALS_RELATIVE_URI'] = ECS_CREDS_RELATIVE_URI;
    /* Seed the cache with credentials whose expiration is in the past so that
       the freshness short-circuit must not fire. Guards against the expiry
       check comparing to a stale timestamp instead of a live clock. */
    globalThis.ngx.shared.instance_credential_cache.set(INSTANCE_CREDENTIAL_CACHE_KEY, JSON.stringify({
        accessKeyId: 'AN_EXPIRED_ACCESS_KEY_ID',
        secretAccessKey: 'AN_EXPIRED_SECRET_ACCESS_KEY',
        sessionToken: 'AN_EXPIRED_SECURITY_TOKEN',
        expiration: '2017-05-17T15:09:54Z',
    }));
    globalThis.ngx.fetch = function (url) {
        console.log(' fetching mock credentials to replace the expired cache');
        recordedUrl = url;

        return Promise.resolve({
            ok: true,
            json: function () {
                return Promise.resolve(MOCK_AWS_CREDS_RESPONSE);
            }
        });
    };
    var r = makeExpect200Request();

    try {
        await awscred.fetchCredentials(r);

        if (recordedUrl !== ECS_CREDS_URL) {
            throw 'Expired cached credentials were not refreshed. ' +
                `Recorded refresh URL: ${recordedUrl}`;
        }
    } finally {
        delete process.env['AWS_CONTAINER_CREDENTIALS_RELATIVE_URI'];
    }
}

async function testFetchCredentialsUsesFreshCache() {
    printHeader('testFetchCredentialsUsesFreshCache');
    clearProviderEnv();
    process.env['AWS_CONTAINER_CREDENTIALS_RELATIVE_URI'] = ECS_CREDS_RELATIVE_URI;
    /* Expiration far enough in the future to stay comfortably beyond the
       4.5-minute early-refresh offset applied to the expiration. */
    globalThis.ngx.shared.instance_credential_cache.set(INSTANCE_CREDENTIAL_CACHE_KEY, JSON.stringify({
        accessKeyId: 'A_FRESH_ACCESS_KEY_ID',
        secretAccessKey: 'A_FRESH_SECRET_ACCESS_KEY',
        sessionToken: 'A_FRESH_SECURITY_TOKEN',
        expiration: '2100-01-01T00:00:00Z',
    }));
    /* Record instead of throwing from the stub: a throw here would be
       swallowed by fetchCredentials' try/catch and resurface only as an
       unexplained 500, hiding the real cause of a regression. */
    var recordedUrl = null;
    globalThis.ngx.fetch = function (url) {
        recordedUrl = url;

        return Promise.resolve({
            ok: true,
            json: function () {
                return Promise.resolve(MOCK_AWS_CREDS_RESPONSE);
            }
        });
    };
    var state = {};
    var r = makeRecordingRequest(state);

    try {
        await awscred.fetchCredentials(r);

        if (recordedUrl !== null) {
            throw 'Fresh cached credentials must not be refreshed. ' +
                `Attempted fetch URL: ${recordedUrl}`;
        }
        if (state.returnedCode !== 200) {
            throw 'Expected 200 status code, got: ' + state.returnedCode;
        }
    } finally {
        delete process.env['AWS_CONTAINER_CREDENTIALS_RELATIVE_URI'];
    }
}

async function testFetchCredentialsInMarginElectsSingleRefresher() {
    printHeader('testFetchCredentialsInMarginElectsSingleRefresher');
    clearProviderEnv();
    process.env['AWS_CONTAINER_CREDENTIALS_RELATIVE_URI'] = ECS_CREDS_RELATIVE_URI;
    /* 60s ahead: inside the 4.5-minute refresh margin but still valid. */
    seedCachedCredentials(new Date(Date.now() + 60000).toISOString());
    const state = {};
    installRecordingFetch(state);
    const r = makeExpect200Request();

    try {
        await awscred.fetchCredentials(r);

        if (state.fetchedUrl !== ECS_CREDS_URL) {
            throw 'In-margin request with a free lock must refresh. ' +
                `Recorded refresh URL: ${state.fetchedUrl}`;
        }
        const lock = globalThis.ngx.shared.credential_refresh_lock.get(CREDENTIAL_REFRESH_LOCK_KEY);
        if (lock !== CREDENTIAL_REFRESH_LOCK_VALUE) {
            throw 'The elected refresher must hold the refresh lock. ' +
                `Lock value: ${lock}`;
        }
    } finally {
        delete process.env['AWS_CONTAINER_CREDENTIALS_RELATIVE_URI'];
    }
}

async function testFetchCredentialsInMarginServesCachedWhenLockHeld() {
    printHeader('testFetchCredentialsInMarginServesCachedWhenLockHeld');
    clearProviderEnv();
    process.env['AWS_CONTAINER_CREDENTIALS_RELATIVE_URI'] = ECS_CREDS_RELATIVE_URI;
    seedCachedCredentials(new Date(Date.now() + 60000).toISOString());
    globalThis.ngx.shared.credential_refresh_lock.set(CREDENTIAL_REFRESH_LOCK_KEY, CREDENTIAL_REFRESH_LOCK_VALUE);
    const fetchState = {};
    installRecordingFetch(fetchState);
    const state = {};
    const r = makeRecordingRequest(state);

    try {
        await awscred.fetchCredentials(r);

        if (fetchState.fetchedUrl !== null) {
            throw 'A request that lost the lock election must not refresh. ' +
                `Attempted fetch URL: ${fetchState.fetchedUrl}`;
        }
        if (state.returnedCode !== 200) {
            throw 'Expected 200 status code, got: ' + state.returnedCode;
        }
        const cached = JSON.parse(globalThis.ngx.shared.instance_credential_cache.get(INSTANCE_CREDENTIAL_CACHE_KEY));
        if (cached.accessKeyId !== 'A_CACHED_ACCESS_KEY_ID') {
            throw 'The cached credentials must not be overwritten. ' +
                `Cached access key: ${cached.accessKeyId}`;
        }
    } finally {
        delete process.env['AWS_CONTAINER_CREDENTIALS_RELATIVE_URI'];
    }
}

async function testFetchCredentialsExpiredCacheBypassesLock() {
    printHeader('testFetchCredentialsExpiredCacheBypassesLock');
    clearProviderEnv();
    process.env['AWS_CONTAINER_CREDENTIALS_RELATIVE_URI'] = ECS_CREDS_RELATIVE_URI;
    /* Truly expired: nothing valid is left to serve, so a held sentinel
       (e.g. from a hung refresher) must not gate the refresh. */
    seedCachedCredentials(new Date(Date.now() - 60000).toISOString());
    globalThis.ngx.shared.credential_refresh_lock.set(CREDENTIAL_REFRESH_LOCK_KEY, CREDENTIAL_REFRESH_LOCK_VALUE);
    const state = {};
    installRecordingFetch(state);
    const r = makeExpect200Request();

    try {
        await awscred.fetchCredentials(r);

        if (state.fetchedUrl !== ECS_CREDS_URL) {
            throw 'Truly expired credentials must refresh even with the lock held. ' +
                `Recorded refresh URL: ${state.fetchedUrl}`;
        }
    } finally {
        delete process.env['AWS_CONTAINER_CREDENTIALS_RELATIVE_URI'];
    }
}

async function testFetchCredentialsColdStartIgnoresLock() {
    printHeader('testFetchCredentialsColdStartIgnoresLock');
    clearProviderEnv();
    process.env['AWS_CONTAINER_CREDENTIALS_RELATIVE_URI'] = ECS_CREDS_RELATIVE_URI;
    /* No cached credentials at all: cold start keeps blocking-fetch-for-all. */
    globalThis.ngx.shared.credential_refresh_lock.set(CREDENTIAL_REFRESH_LOCK_KEY, CREDENTIAL_REFRESH_LOCK_VALUE);
    const state = {};
    installRecordingFetch(state);
    const r = makeExpect200Request();

    try {
        await awscred.fetchCredentials(r);

        if (state.fetchedUrl !== ECS_CREDS_URL) {
            throw 'A cold start must fetch even with the lock held. ' +
                `Recorded refresh URL: ${state.fetchedUrl}`;
        }
    } finally {
        delete process.env['AWS_CONTAINER_CREDENTIALS_RELATIVE_URI'];
    }
}

async function testFetchCredentialsNumericEpochExpirationInMargin() {
    printHeader('testFetchCredentialsNumericEpochExpirationInMargin');
    clearProviderEnv();
    process.env['AWS_CONTAINER_CREDENTIALS_RELATIVE_URI'] = ECS_CREDS_RELATIVE_URI;
    /* Numeric expirations are epoch SECONDS; pins the x1000 conversion
       feeding the margin logic - a regression comparing seconds as
       milliseconds would look ancient and herd. */
    seedCachedCredentials(Math.floor((Date.now() + 60000) / 1000));
    globalThis.ngx.shared.credential_refresh_lock.set(CREDENTIAL_REFRESH_LOCK_KEY, CREDENTIAL_REFRESH_LOCK_VALUE);
    const fetchState = {};
    installRecordingFetch(fetchState);
    const state = {};
    const r = makeRecordingRequest(state);

    try {
        await awscred.fetchCredentials(r);

        if (fetchState.fetchedUrl !== null) {
            throw 'An in-margin numeric expiration must serve from cache when the lock is held. ' +
                `Attempted fetch URL: ${fetchState.fetchedUrl}`;
        }
        if (state.returnedCode !== 200) {
            throw 'Expected 200 status code, got: ' + state.returnedCode;
        }
    } finally {
        delete process.env['AWS_CONTAINER_CREDENTIALS_RELATIVE_URI'];
    }
}

async function testFetchCredentialsNaNExpirationRefetches() {
    printHeader('testFetchCredentialsNaNExpirationRefetches');
    clearProviderEnv();
    process.env['AWS_CONTAINER_CREDENTIALS_RELATIVE_URI'] = ECS_CREDS_RELATIVE_URI;
    /* An unparseable expiration means the cached credentials cannot be
       trusted to be valid, so the election must be skipped. */
    seedCachedCredentials('not-a-date');
    globalThis.ngx.shared.credential_refresh_lock.set(CREDENTIAL_REFRESH_LOCK_KEY, CREDENTIAL_REFRESH_LOCK_VALUE);
    const state = {};
    installRecordingFetch(state);
    const r = makeExpect200Request();

    try {
        await awscred.fetchCredentials(r);

        if (state.fetchedUrl !== ECS_CREDS_URL) {
            throw 'An unparseable expiration must refresh even with the lock held. ' +
                `Recorded refresh URL: ${state.fetchedUrl}`;
        }
    } finally {
        delete process.env['AWS_CONTAINER_CREDENTIALS_RELATIVE_URI'];
    }
}

async function testFetchCredentialsInMarginHolderFailureServesCached() {
    printHeader('testFetchCredentialsInMarginHolderFailureServesCached');
    clearProviderEnv();
    process.env['AWS_CONTAINER_CREDENTIALS_RELATIVE_URI'] = ECS_CREDS_RELATIVE_URI;
    seedCachedCredentials(new Date(Date.now() + 60000).toISOString());
    const fetchState = {};
    installFailingFetch(fetchState);
    const state = {};
    const r = makeRecordingRequest(state);

    try {
        await awscred.fetchCredentials(r);

        if (fetchState.fetchedUrl !== ECS_CREDS_URL) {
            throw 'The elected refresher must have attempted the refresh. ' +
                `Recorded refresh URL: ${fetchState.fetchedUrl}`;
        }
        if (state.returnedCode !== 200) {
            throw 'A failed refresh with still-valid cached credentials must ' +
                'serve from cache, got: ' + state.returnedCode;
        }
        const cached = JSON.parse(globalThis.ngx.shared.instance_credential_cache.get(INSTANCE_CREDENTIAL_CACHE_KEY));
        if (cached.accessKeyId !== 'A_CACHED_ACCESS_KEY_ID') {
            throw 'A failed refresh must not overwrite the cached credentials. ' +
                `Cached access key: ${cached.accessKeyId}`;
        }
        const lock = globalThis.ngx.shared.credential_refresh_lock.get(CREDENTIAL_REFRESH_LOCK_KEY);
        if (lock !== CREDENTIAL_REFRESH_LOCK_VALUE) {
            throw 'The lock must stay held after a failed refresh so its ' +
                `timeout paces the retries. Lock value: ${lock}`;
        }
    } finally {
        delete process.env['AWS_CONTAINER_CREDENTIALS_RELATIVE_URI'];
    }
}

async function testFetchCredentialsColdStartFailureStill500s() {
    printHeader('testFetchCredentialsColdStartFailureStill500s');
    clearProviderEnv();
    process.env['AWS_CONTAINER_CREDENTIALS_RELATIVE_URI'] = ECS_CREDS_RELATIVE_URI;
    const fetchState = {};
    installFailingFetch(fetchState);
    const state = {};
    const r = makeRecordingRequest(state);

    try {
        await awscred.fetchCredentials(r);

        if (state.returnedCode !== 500) {
            throw 'A cold-start fetch failure must surface as a 500, got: ' +
                state.returnedCode;
        }
    } finally {
        delete process.env['AWS_CONTAINER_CREDENTIALS_RELATIVE_URI'];
    }
}

async function testFetchCredentialsInMarginKeyValStoreUsesLock() {
    printHeader('testFetchCredentialsInMarginKeyValStoreUsesLock');
    clearProviderEnv();
    process.env['AWS_CONTAINER_CREDENTIALS_RELATIVE_URI'] = ECS_CREDS_RELATIVE_URI;
    /* Plus path: credentials come from the keyval store via r.variables, but
       the sentinel still lives in the njs shared dict - the election must be
       backend-independent. */
    globalThis.ngx.shared.credential_refresh_lock.set(CREDENTIAL_REFRESH_LOCK_KEY, CREDENTIAL_REFRESH_LOCK_VALUE);
    const fetchState = {};
    installRecordingFetch(fetchState);
    const state = {};
    const r = makeRecordingRequest(state);
    r.variables = {
        cache_instance_credentials_enabled: 1,
        instance_credential_json: JSON.stringify(
            makeCachedCredentials(new Date(Date.now() + 60000).toISOString()))
    };

    try {
        await awscred.fetchCredentials(r);

        if (fetchState.fetchedUrl !== null) {
            throw 'An in-margin keyval request that lost the election must not refresh. ' +
                `Attempted fetch URL: ${fetchState.fetchedUrl}`;
        }
        if (state.returnedCode !== 200) {
            throw 'Expected 200 status code, got: ' + state.returnedCode;
        }
    } finally {
        delete process.env['AWS_CONTAINER_CREDENTIALS_RELATIVE_URI'];
    }
}

function testTryAcquireCredentialRefreshLock() {
    printHeader('testTryAcquireCredentialRefreshLock');
    const r = {
        log: function(msg) {
            console.log(msg);
        },
    };

    try {
        resetSharedCredentialCache();
        if (awscred._tryAcquireCredentialRefreshLock(r) !== true) {
            throw 'The first acquisition on a free lock must succeed';
        }
        if (awscred._tryAcquireCredentialRefreshLock(r) !== false) {
            throw 'A second acquisition on a held lock must fail';
        }

        /* Fail-open when the lock zone is missing (e.g. a custom NGINX
           configuration that predates GH-591): refresh must proceed. */
        globalThis.ngx.shared = {
            instance_credential_cache: credentialCacheMock.makeSharedCredentialCache()
        };
        if (awscred._tryAcquireCredentialRefreshLock(r) !== true) {
            throw 'A missing lock zone must fail open and allow the refresh';
        }

        /* Fail-open when add() throws (e.g. SharedMemoryError on a full
           zone): refresh must proceed. */
        globalThis.ngx.shared = {
            credential_refresh_lock: {
                add: function() {
                    throw 'SharedMemoryError: no free space';
                }
            }
        };
        if (awscred._tryAcquireCredentialRefreshLock(r) !== true) {
            throw 'A throwing add() must fail open and allow the refresh';
        }
    } finally {
        resetSharedCredentialCache();
    }
}

async function testEcsCredentialRetrieval() {
    printHeader('testEcsCredentialRetrieval');
    clearProviderEnv();
    var recordedUrl = null;
    process.env['AWS_CONTAINER_CREDENTIALS_RELATIVE_URI'] = ECS_CREDS_RELATIVE_URI;
    globalThis.ngx.fetch = function (url) {
        console.log(' fetching mock credentials');
        recordedUrl = url;

        return Promise.resolve({
            ok: true,
            json: function () {
                return Promise.resolve(MOCK_AWS_CREDS_RESPONSE);
            }
        });
    };
    var r = makeExpect200Request();

    try {
        await awscred.fetchCredentials(r);

        if (recordedUrl !== ECS_CREDS_URL) {
            throw `No or wrong ECS credentials fetch URL recorded: ${recordedUrl}`;
        }

        /* The integration ECS mock cannot serve a Token (the S3 origin rejects
           fabricated session tokens), so the Token -> sessionToken -> cache
           seam is pinned here instead. */
        var cached = JSON.parse(globalThis.ngx.shared.instance_credential_cache
            .get(INSTANCE_CREDENTIAL_CACHE_KEY));
        if (cached.sessionToken !== MOCK_AWS_CREDS_RESPONSE.Token) {
            throw 'ECS session token was not cached as sessionToken. ' +
                `Actual: [${cached.sessionToken}]`;
        }
    } finally {
        delete process.env['AWS_CONTAINER_CREDENTIALS_RELATIVE_URI'];
    }
}

async function testEc2CredentialRetrieval() {
    printHeader('testEc2CredentialRetrieval');
    clearProviderEnv();
    var credentialsIssued = false;
    globalThis.ngx.fetch = function (url, options) {
        if (url === IMDS_TOKEN_URL && options && options.method === 'PUT') {
            return Promise.resolve({
                ok: true,
                text: function () {
                    return Promise.resolve('A_TOKEN');
                },
            });
        } else if (url === IMDS_SECURITY_CREDS_URL) {
            if (options && options.headers && options.headers['x-aws-ec2-metadata-token'] === 'A_TOKEN') {
                return Promise.resolve({
                    ok: true,
                    text: function () {
                        return Promise.resolve('A_ROLE_NAME');
                    },
                });
            } else {
                throw 'IMDSv2 token missing or invalid on the security credentials request';
            }
        }  else if (url === IMDS_SECURITY_CREDS_URL + 'A_ROLE_NAME') {
            if (options && options.headers && options.headers['x-aws-ec2-metadata-token'] === 'A_TOKEN') {
                return Promise.resolve({
                    ok: true,
                    json: function () {
                        credentialsIssued = true;
                        return Promise.resolve(MOCK_AWS_CREDS_RESPONSE);
                    },
                });
            } else {
                throw 'IMDSv2 token missing or invalid on the role credentials request';
            }
        } else {
            throw 'Invalid request URL: ' + url;
        }
    };
    var r = makeExpect200Request();

    await awscred.fetchCredentials(r);

    if (!credentialsIssued) {
        throw 'Did not reach the point where EC2 credentials were issued.';
    }
}

async function testEKSPodIdentityCredentialRetrieval() {
    printHeader('testEKSPodIdentityCredentialRetrieval');
    var originalTokenFile = process.env['AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE'];
    clearProviderEnv();
    var tokenFile = tempFilePath('eks-happy-token-unit-test', '');
    var testToken = 'A_TOKEN';
    fs.writeFileSync(tokenFile, testToken);
    process.env['AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE'] = tokenFile;
    var credentialsIssued = false;
    globalThis.ngx.fetch = function(url, options) {
        console.log(' fetching eks pod identity mock credentials');
        if (url === 'http://169.254.170.23/v1/credentials') {
            if (options && options.headers && options.headers['Authorization'] &&
                options.headers['Authorization'].toString() === testToken) {
                return Promise.resolve({
                    ok: true,
                    json: function() {
                        credentialsIssued = true;
                        return Promise.resolve({
                            AccessKeyId: 'AN_ACCESS_KEY_ID',
                            Expiration: '2017-05-17T15:09:54Z',
                            AccountId: 'AN_ACCOUNT_ID',
                            SecretAccessKey: 'A_SECRET_ACCESS_KEY',
                            Token: 'A_SECURITY_TOKEN',
                        });
                    },
                });
            } else {
                throw 'Invalid token passed to the EKS Pod Identity agent';
            }
        } else {
            throw 'Invalid request URL: ' + url;
        }
    };
    var r = makeExpect200Request();

    try {
        await awscred.fetchCredentials(r);

        if (!credentialsIssued) {
            throw 'Did not reach the point where EKS Pod Identity credentials were issued.';
        }
    } finally {
        restoreEnv('AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE', originalTokenFile);
        removeIfExists(tokenFile);
    }
}

async function testEKSPodIdentityCredentialRetrievalNon200Response() {
    printHeader('testEKSPodIdentityCredentialRetrievalNon200Response');
    var originalTokenFile = process.env['AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE'];
    clearProviderEnv();
    var tokenFile = tempFilePath('eks-non200-token-unit-test', '');
    var testToken = 'A_TOKEN';
    fs.writeFileSync(tokenFile, testToken);
    process.env['AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE'] = tokenFile;
    var non200ResponseServed = false;
    var errorBodyParsedAsCredentials = false;
    var state = {returnedCode: null};
    var r = makeRecordingRequest(state);
    globalThis.ngx.fetch = function(url, options) {
        console.log(' fetching eks pod identity mock error response');
        if (url === 'http://169.254.170.23/v1/credentials') {
            if (options && options.headers && options.headers['Authorization'] &&
                options.headers['Authorization'].toString() === testToken) {
                non200ResponseServed = true;
                return Promise.resolve({
                    ok: false,
                    status: 503,
                    json: function() {
                        // A non-200 body must never be parsed as credentials.
                        errorBodyParsedAsCredentials = true;
                        return Promise.resolve({
                            message: 'Service Unavailable',
                        });
                    },
                });
            } else {
                throw 'Invalid token passed to the EKS Pod Identity agent';
            }
        } else {
            throw 'Invalid request URL: ' + url;
        }
    };

    try {
        await awscred.fetchCredentials(r);

        if (!non200ResponseServed) {
            throw 'The mocked non-200 EKS Pod Identity response was never served.';
        }
        if (errorBodyParsedAsCredentials) {
            throw 'A non-200 EKS Pod Identity agent response was parsed as credentials.';
        }
        if (state.returnedCode !== 500) {
            throw 'Expected the credentials fetch to fail with 500, got: ' + state.returnedCode;
        }
        if (globalThis.ngx.shared.instance_credential_cache.get(INSTANCE_CREDENTIAL_CACHE_KEY)) {
            throw 'Credentials must not be cached from a non-200 response.';
        }
    } finally {
        restoreEnv('AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE', originalTokenFile);
        removeIfExists(tokenFile);
    }
}

async function testEc2CredentialRetrievalNon200Response() {
    printHeader('testEc2CredentialRetrievalNon200Response');
    clearProviderEnv();
    var non200ResponseServed = false;
    var errorBodyParsedAsCredentials = false;
    var state = {returnedCode: null};
    var r = makeRecordingRequest(state);
    globalThis.ngx.fetch = function (url, options) {
        if (url === IMDS_TOKEN_URL && options && options.method === 'PUT') {
            return Promise.resolve({
                ok: true,
                text: function () {
                    return Promise.resolve('A_TOKEN');
                },
            });
        } else if (url === IMDS_SECURITY_CREDS_URL) {
            return Promise.resolve({
                ok: true,
                text: function () {
                    return Promise.resolve('A_ROLE_NAME');
                },
            });
        } else if (url === IMDS_SECURITY_CREDS_URL + 'A_ROLE_NAME') {
            non200ResponseServed = true;
            return Promise.resolve({
                ok: false,
                status: 503,
                json: function () {
                    // A non-200 body must never be parsed as credentials.
                    errorBodyParsedAsCredentials = true;
                    return Promise.resolve({
                        message: 'Service Unavailable',
                    });
                },
            });
        } else {
            throw 'Invalid request URL: ' + url;
        }
    };

    await awscred.fetchCredentials(r);

    if (!non200ResponseServed) {
        throw 'The mocked non-200 EC2 credentials response was never served.';
    }
    if (errorBodyParsedAsCredentials) {
        throw 'A non-200 EC2 metadata response was parsed as credentials.';
    }
    if (state.returnedCode !== 500) {
        throw 'Expected the credentials fetch to fail with 500, got: ' + state.returnedCode;
    }
    if (globalThis.ngx.shared.instance_credential_cache.get(INSTANCE_CREDENTIAL_CACHE_KEY)) {
        throw 'Credentials must not be cached from a non-200 response.';
    }
}

async function testEc2CredentialRetrievalIMDSv1Fallback() {
    printHeader('testEc2CredentialRetrievalIMDSv1Fallback');
    clearProviderEnv();
    var credentialsIssued = false;
    var r = makeExpect200Request();
    globalThis.ngx.fetch = function (url, options) {
        if (url === IMDS_TOKEN_URL && options && options.method === 'PUT') {
            // Simulate an IMDSv1-only metadata service rejecting the token request.
            return Promise.resolve({
                ok: false,
                status: 405,
            });
        }
        if (options && options.headers && 'x-aws-ec2-metadata-token' in options.headers) {
            throw 'IMDSv2 token header must not be sent after a rejected token request';
        }
        if (url === IMDS_SECURITY_CREDS_URL) {
            return Promise.resolve({
                ok: true,
                text: function () {
                    return Promise.resolve('A_ROLE_NAME');
                },
            });
        } else if (url === IMDS_SECURITY_CREDS_URL + 'A_ROLE_NAME') {
            return Promise.resolve({
                ok: true,
                json: function () {
                    credentialsIssued = true;
                    return Promise.resolve(MOCK_AWS_CREDS_RESPONSE);
                },
            });
        } else {
            throw 'Invalid request URL: ' + url;
        }
    };

    await awscred.fetchCredentials(r);

    if (!credentialsIssued) {
        throw 'Did not reach the point where EC2 credentials were issued via IMDSv1.';
    }
}

async function testEc2CredentialRetrievalIMDSv1FallbackOnTokenError() {
    printHeader('testEc2CredentialRetrievalIMDSv1FallbackOnTokenError');
    clearProviderEnv();
    var credentialsIssued = false;
    var r = makeExpect200Request();
    globalThis.ngx.fetch = function (url, options) {
        if (url === IMDS_TOKEN_URL && options && options.method === 'PUT') {
            /* Simulate a dropped token response, e.g. the instance's
               HttpPutResponseHopLimit being exhausted by a container
               network hop. */
            return Promise.reject(new Error('connection timed out'));
        }
        if (options && options.headers && 'x-aws-ec2-metadata-token' in options.headers) {
            throw 'IMDSv2 token header must not be sent after a failed token request';
        }
        if (url === IMDS_SECURITY_CREDS_URL) {
            return Promise.resolve({
                ok: true,
                text: function () {
                    return Promise.resolve('A_ROLE_NAME');
                },
            });
        } else if (url === IMDS_SECURITY_CREDS_URL + 'A_ROLE_NAME') {
            return Promise.resolve({
                ok: true,
                json: function () {
                    credentialsIssued = true;
                    return Promise.resolve(MOCK_AWS_CREDS_RESPONSE);
                },
            });
        } else {
            throw 'Invalid request URL: ' + url;
        }
    };

    await awscred.fetchCredentials(r);

    if (!credentialsIssued) {
        throw 'Did not reach the point where EC2 credentials were issued via IMDSv1.';
    }
}

async function testEc2CredentialRetrievalTokenEndpointTransientError() {
    printHeader('testEc2CredentialRetrievalTokenEndpointTransientError');
    clearProviderEnv();
    var imdsv1RequestMade = false;
    var state = {returnedCode: null};
    var r = makeRecordingRequest(state);
    globalThis.ngx.fetch = function (url, options) {
        if (url === IMDS_TOKEN_URL && options && options.method === 'PUT') {
            /* A transient throttle must fail the fetch rather than silently
               downgrading to a token-less IMDSv1 request. */
            return Promise.resolve({
                ok: false,
                status: 429,
            });
        }
        imdsv1RequestMade = true;
        throw 'No request should be made after a transient token endpoint failure: ' + url;
    };

    await awscred.fetchCredentials(r);

    if (imdsv1RequestMade) {
        throw 'A token-less IMDSv1 request was made after a transient token endpoint failure.';
    }
    if (state.returnedCode !== 500) {
        throw 'Expected the credentials fetch to fail with 500, got: ' + state.returnedCode;
    }
    if (globalThis.ngx.shared.instance_credential_cache.get(INSTANCE_CREDENTIAL_CACHE_KEY)) {
        throw 'Credentials must not be cached after a failed token request.';
    }
}

async function testEc2CredentialRetrievalIMDSv1FallbackDisabled() {
    printHeader('testEc2CredentialRetrievalIMDSv1FallbackDisabled');
    clearProviderEnv();
    var originalV1Disabled = process.env['AWS_EC2_METADATA_V1_DISABLED'];
    var imdsv1RequestMade = false;
    var state = {returnedCode: null};
    var r = makeRecordingRequest(state);
    globalThis.ngx.fetch = function (url, options) {
        if (url === IMDS_TOKEN_URL && options && options.method === 'PUT') {
            /* A status that would normally trigger the IMDSv1 fallback. */
            return Promise.resolve({
                ok: false,
                status: 404,
            });
        }
        imdsv1RequestMade = true;
        throw 'No request should be made when the IMDSv1 fallback is disabled: ' + url;
    };

    try {
        process.env['AWS_EC2_METADATA_V1_DISABLED'] = 'true';
        await awscred.fetchCredentials(r);

        if (imdsv1RequestMade) {
            throw 'A token-less IMDSv1 request was made although the fallback is disabled.';
        }
        if (state.returnedCode !== 500) {
            throw 'Expected the credentials fetch to fail with 500, got: ' + state.returnedCode;
        }
        if (globalThis.ngx.shared.instance_credential_cache.get(INSTANCE_CREDENTIAL_CACHE_KEY)) {
            throw 'Credentials must not be cached after a failed token request.';
        }
    } finally {
        restoreEnv('AWS_EC2_METADATA_V1_DISABLED', originalV1Disabled);
    }
}

async function testWebIdentityCredentialRetrievalNon200Response() {
    printHeader('testWebIdentityCredentialRetrievalNon200Response');
    var originalTokenFile = process.env['AWS_WEB_IDENTITY_TOKEN_FILE'];
    var originalRoleArn = process.env['AWS_ROLE_ARN'];
    var originalRoleSessionName = process.env['AWS_ROLE_SESSION_NAME'];
    var originalStsEndpoint = process.env['STS_ENDPOINT'];
    clearProviderEnv();
    var tokenFile = tempFilePath('web-identity-token-unit-test', '');
    fs.writeFileSync(tokenFile, 'A_WEB_IDENTITY_TOKEN');
    var non200ResponseServed = false;
    var errorBodyParsedAsCredentials = false;
    var state = {returnedCode: null};
    var r = makeRecordingRequest(state);
    globalThis.ngx.fetch = function (url) {
        if (url.startsWith('https://sts.unit-test.example.com?')) {
            non200ResponseServed = true;
            return Promise.resolve({
                ok: false,
                status: 400,
                text: function () {
                    return Promise.resolve('{"Error":{"Code":"ExpiredTokenException"}}');
                },
                json: function () {
                    // A non-200 body must never be parsed as credentials.
                    errorBodyParsedAsCredentials = true;
                    return Promise.resolve({});
                },
            });
        } else {
            throw 'Invalid request URL: ' + url;
        }
    };

    try {
        process.env['AWS_WEB_IDENTITY_TOKEN_FILE'] = tokenFile;
        process.env['AWS_ROLE_ARN'] = 'arn:aws:iam::000000000000:role/unit-test';
        process.env['AWS_ROLE_SESSION_NAME'] = 'unit-test';
        process.env['STS_ENDPOINT'] = 'https://sts.unit-test.example.com';
        await awscred.fetchCredentials(r);

        if (!non200ResponseServed) {
            throw 'The mocked non-200 STS response was never served.';
        }
        if (errorBodyParsedAsCredentials) {
            throw 'A non-200 STS response was parsed as credentials.';
        }
        if (state.returnedCode !== 500) {
            throw 'Expected the credentials fetch to fail with 500, got: ' + state.returnedCode;
        }
        if (globalThis.ngx.shared.instance_credential_cache.get(INSTANCE_CREDENTIAL_CACHE_KEY)) {
            throw 'Credentials must not be cached from a non-200 response.';
        }
    } finally {
        restoreEnv('AWS_WEB_IDENTITY_TOKEN_FILE', originalTokenFile);
        restoreEnv('AWS_ROLE_ARN', originalRoleArn);
        restoreEnv('AWS_ROLE_SESSION_NAME', originalRoleSessionName);
        restoreEnv('STS_ENDPOINT', originalStsEndpoint);
        removeIfExists(tokenFile);
    }
}

/**
 * Saves, clears and later restores the env vars the AssumeRole tests touch,
 * so each test starts from a deterministic AssumeRole configuration and
 * leaks nothing into the tests that follow.
 */
async function withAssumeRoleEnv(testBody) {
    var original = {
        'AWS_ROLE_ARN': process.env['AWS_ROLE_ARN'],
        'AWS_ROLE_SESSION_NAME': process.env['AWS_ROLE_SESSION_NAME'],
        'AWS_WEB_IDENTITY_TOKEN_FILE': process.env['AWS_WEB_IDENTITY_TOKEN_FILE'],
        'STS_ENDPOINT': process.env['STS_ENDPOINT'],
        'AWS_STS_REGIONAL_ENDPOINTS': process.env['AWS_STS_REGIONAL_ENDPOINTS'],
        'AWS_REGION': process.env['AWS_REGION'],
        'S3_REGION': process.env['S3_REGION'],
        'AWS_ACCESS_KEY_ID': process.env['AWS_ACCESS_KEY_ID'],
        /* Restore-only: the helper never clears the secret, but the tests
           that exercise the no-statics ladder delete it and rely on this
           restore to put the runner-preset value back. */
        'AWS_SECRET_ACCESS_KEY': process.env['AWS_SECRET_ACCESS_KEY'],
    };
    clearProviderEnv();
    delete process.env['AWS_ROLE_SESSION_NAME'];
    delete process.env['STS_ENDPOINT'];
    delete process.env['AWS_STS_REGIONAL_ENDPOINTS'];
    delete process.env['AWS_REGION'];
    /* The runner presets S3_REGION, which participates in the STS
       signing-region fallback; clear it so every test starts from the
       us-east-1 last resort and opts into regions explicitly. */
    delete process.env['S3_REGION'];
    /* clearProviderEnv removes the access key id; the AssumeRole tests need
       the full static pair back (the secret is preset by the runner). */
    process.env['AWS_ACCESS_KEY_ID'] = 'unit_test';

    try {
        await testBody();
    } finally {
        Object.keys(original).forEach(function(name) {
            restoreEnv(name, original[name]);
        });
    }
}

/**
 * Builds the Response-alike a successful mocked AssumeRole call resolves
 * with. Shared by every ngx.fetch mock that answers with
 * MOCK_ASSUME_ROLE_XML_RESPONSE.
 */
function makeStsOkXmlResponse() {
    return Promise.resolve({
        ok: true,
        status: 200,
        text: function () {
            return Promise.resolve(MOCK_ASSUME_ROLE_XML_RESPONSE);
        },
    });
}

/**
 * The SignedHeaders list and the X-Amz-Security-Token request header depend
 * on whether the suite run has AWS_SESSION_TOKEN set (the runner executes
 * every test file twice, with and without it).
 */
function expectedSignedHeaders() {
    if ('AWS_SESSION_TOKEN' in process.env) {
        return 'host;x-amz-content-sha256;x-amz-date;x-amz-security-token';
    }
    return 'host;x-amz-content-sha256;x-amz-date';
}

async function testAssumeRoleCredentialRetrieval() {
    printHeader('testAssumeRoleCredentialRetrieval');
    await withAssumeRoleEnv(async function() {
        process.env['AWS_ROLE_ARN'] = MOCK_ROLE_ARN;
        process.env['STS_ENDPOINT'] = MOCK_STS_ENDPOINT;

        var expectedBody = 'Action=AssumeRole' +
            '&RoleArn=' + encodeURIComponent(MOCK_ROLE_ARN) +
            '&RoleSessionName=nginx-s3-gateway' +
            '&Version=2011-06-15';
        var requestSeen = false;
        globalThis.ngx.fetch = function (url, options) {
            requestSeen = true;
            if (url !== MOCK_STS_ENDPOINT) {
                throw 'Unexpected STS URL: ' + url;
            }
            if (options.method !== 'POST') {
                throw 'AssumeRole must be sent as POST, got: ' + options.method;
            }
            if (options.body !== expectedBody) {
                throw 'Unexpected AssumeRole body: ' + options.body;
            }
            if (options.headers['Content-Type'] !== 'application/x-www-form-urlencoded') {
                throw 'Unexpected Content-Type: ' + options.headers['Content-Type'];
            }
            var expectedPayloadHash = mod_crypto.createHash('sha256')
                .update(expectedBody).digest('hex');
            if (options.headers['X-Amz-Content-Sha256'] !== expectedPayloadHash) {
                throw 'X-Amz-Content-Sha256 does not match the body hash';
            }
            if (!/^\d{8}T\d{6}Z$/.test(options.headers['X-Amz-Date'])) {
                throw 'Malformed X-Amz-Date: ' + options.headers['X-Amz-Date'];
            }
            var auth = options.headers['Authorization'];
            if (!auth.startsWith('AWS4-HMAC-SHA256 Credential=unit_test/')) {
                throw 'Unexpected Authorization credential: ' + auth;
            }
            /* A custom STS_ENDPOINT with no AWS_REGION must be signed with
               the us-east-1 fallback scope. */
            if (auth.indexOf('/us-east-1/sts/aws4_request,') < 0) {
                throw 'Authorization scope is not us-east-1/sts: ' + auth;
            }
            if (auth.indexOf('SignedHeaders=' + expectedSignedHeaders() + ',') < 0) {
                throw 'Unexpected SignedHeaders in: ' + auth;
            }
            var hasTokenHeader = 'X-Amz-Security-Token' in options.headers;
            if (hasTokenHeader !== ('AWS_SESSION_TOKEN' in process.env)) {
                throw 'X-Amz-Security-Token header presence must follow the source session token';
            }
            return makeStsOkXmlResponse();
        };

        await awscred.fetchCredentials(makeExpect200Request());

        if (!requestSeen) {
            throw 'The mocked STS endpoint was never called.';
        }
        var cached = JSON.parse(
            globalThis.ngx.shared.instance_credential_cache.get(INSTANCE_CREDENTIAL_CACHE_KEY));
        if (cached.accessKeyId !== 'STS_ACCESS_KEY_ID' ||
            cached.secretAccessKey !== 'STS_SECRET_ACCESS_KEY' ||
            cached.sessionToken !== 'STS_SESSION_TOKEN' ||
            cached.expiration !== '2100-01-01T00:00:00Z') {
            throw 'Cached credentials are not the assumed-role credentials: ' +
                JSON.stringify(cached);
        }
        /* The static credentials must not win reads while AssumeRole mode is
           active - S3 requests have to be signed with the assumed set. */
        var read = awscred.readCredentials({});
        if (read.accessKeyId !== 'STS_ACCESS_KEY_ID') {
            throw 'readCredentials returned the static credentials in AssumeRole mode';
        }
    });
}

async function testAssumeRoleCredentialRetrievalNon200Response() {
    printHeader('testAssumeRoleCredentialRetrievalNon200Response');
    await withAssumeRoleEnv(async function() {
        process.env['AWS_ROLE_ARN'] = MOCK_ROLE_ARN;
        process.env['STS_ENDPOINT'] = MOCK_STS_ENDPOINT;

        var state = {returnedCode: null};
        globalThis.ngx.fetch = function () {
            return Promise.resolve({
                ok: false,
                status: 403,
                text: function () {
                    return Promise.resolve('<ErrorResponse><Error><Code>SignatureDoesNotMatch</Code></Error></ErrorResponse>');
                },
            });
        };

        await awscred.fetchCredentials(makeRecordingRequest(state));

        if (state.returnedCode !== 500) {
            throw 'Expected the credentials fetch to fail with 500, got: ' + state.returnedCode;
        }
        if (globalThis.ngx.shared.instance_credential_cache.get(INSTANCE_CREDENTIAL_CACHE_KEY)) {
            throw 'Credentials must not be cached from a non-200 response.';
        }
    });
}

async function testAssumeRoleCredentialRetrievalMalformedResponse() {
    printHeader('testAssumeRoleCredentialRetrievalMalformedResponse');
    await withAssumeRoleEnv(async function() {
        process.env['AWS_ROLE_ARN'] = MOCK_ROLE_ARN;
        process.env['STS_ENDPOINT'] = MOCK_STS_ENDPOINT;

        var bodies = ['<oops', '<Whatever/>'];
        for (var i = 0; i < bodies.length; i++) {
            var responseBody = bodies[i];
            var state = {returnedCode: null};
            globalThis.ngx.fetch = function () {
                return Promise.resolve({
                    ok: true,
                    status: 200,
                    text: function () {
                        return Promise.resolve(responseBody);
                    },
                });
            };

            await awscred.fetchCredentials(makeRecordingRequest(state));

            if (state.returnedCode !== 500) {
                throw 'Expected 500 for response body ' + responseBody +
                    ', got: ' + state.returnedCode;
            }
            if (globalThis.ngx.shared.instance_credential_cache.get(INSTANCE_CREDENTIAL_CACHE_KEY)) {
                throw 'Credentials must not be cached from an unparseable response.';
            }
        }
    });
}

async function testAssumeRoleStsRegionalEndpoint() {
    printHeader('testAssumeRoleStsRegionalEndpoint');
    await withAssumeRoleEnv(async function() {
        process.env['AWS_ROLE_ARN'] = MOCK_ROLE_ARN;
        process.env['AWS_STS_REGIONAL_ENDPOINTS'] = 'regional';
        process.env['AWS_REGION'] = 'eu-west-1';

        var requestSeen = false;
        globalThis.ngx.fetch = function (url, options) {
            requestSeen = true;
            if (url !== 'https://sts.eu-west-1.amazonaws.com') {
                throw 'Unexpected regional STS URL: ' + url;
            }
            if (options.headers['Authorization'].indexOf('/eu-west-1/sts/aws4_request,') < 0) {
                throw 'Authorization scope is not eu-west-1/sts: ' +
                    options.headers['Authorization'];
            }
            return makeStsOkXmlResponse();
        };
        await awscred.fetchCredentials(makeExpect200Request());
        if (!requestSeen) {
            throw 'The mocked regional STS endpoint was never called.';
        }

        /* The regional model without a region is a configuration error and
           must fail before any request is made. The mock answers with valid
           credentials rather than throwing: a throw would be swallowed by
           fetchCredentials into the same 500 this test expects, making the
           no-request claim unfalsifiable, whereas a regression that does
           issue a request (e.g. a defaulted region) now caches credentials
           and returns 200, failing both assertions. */
        resetSharedCredentialCache();
        delete process.env['AWS_REGION'];
        var state = {returnedCode: null};
        var requestMade = false;
        globalThis.ngx.fetch = function () {
            requestMade = true;
            return makeStsOkXmlResponse();
        };
        await awscred.fetchCredentials(makeRecordingRequest(state));
        if (requestMade) {
            throw 'No request may be made when AWS_REGION is missing';
        }
        if (state.returnedCode !== 500) {
            throw 'Expected 500 without AWS_REGION, got: ' + state.returnedCode;
        }
    });
}

async function testAssumeRoleSessionNameFromEnv() {
    printHeader('testAssumeRoleSessionNameFromEnv');
    await withAssumeRoleEnv(async function() {
        process.env['AWS_ROLE_ARN'] = MOCK_ROLE_ARN;
        process.env['STS_ENDPOINT'] = MOCK_STS_ENDPOINT;
        process.env['AWS_ROLE_SESSION_NAME'] = 'custom@name';

        var requestSeen = false;
        globalThis.ngx.fetch = function (url, options) {
            requestSeen = true;
            if (options.body.indexOf('&RoleSessionName=custom%40name&') < 0) {
                throw 'Session name was not percent-encoded into the body: ' + options.body;
            }
            return makeStsOkXmlResponse();
        };
        await awscred.fetchCredentials(makeExpect200Request());
        if (!requestSeen) {
            throw 'The mocked STS endpoint was never called.';
        }
    });
}

async function testWebIdentityTokenFileDisablesAssumeRole() {
    printHeader('testWebIdentityTokenFileDisablesAssumeRole');
    var tokenFile = tempFilePath('web-identity-token-precedence-test', '');
    fs.writeFileSync(tokenFile, 'A_WEB_IDENTITY_TOKEN');
    try {
        await withAssumeRoleEnv(async function() {
            process.env['AWS_ROLE_ARN'] = MOCK_ROLE_ARN;
            process.env['STS_ENDPOINT'] = MOCK_STS_ENDPOINT;
            process.env['AWS_WEB_IDENTITY_TOKEN_FILE'] = tokenFile;

            /* With a web identity token file configured, AssumeRole mode is
               off, so the pre-existing semantics apply unchanged: static
               credentials win outright and no STS call of either kind is
               made. */
            globalThis.ngx.fetch = function (url) {
                throw 'No credential fetch may happen when static credentials win: ' + url;
            };
            await awscred.fetchCredentials(makeExpect200Request());
            if (globalThis.ngx.shared.instance_credential_cache.get(INSTANCE_CREDENTIAL_CACHE_KEY)) {
                throw 'Nothing may be cached when static credentials win.';
            }
            var read = awscred.readCredentials({});
            if (read.accessKeyId !== 'unit_test') {
                throw 'readCredentials must return the static credentials when a token file disables AssumeRole mode';
            }
        });
    } finally {
        removeIfExists(tokenFile);
    }
}

async function testWebIdentityDefaultRoleSessionName() {
    printHeader('testWebIdentityDefaultRoleSessionName');
    var tokenFile = tempFilePath('web-identity-token-session-name-test', '');
    fs.writeFileSync(tokenFile, 'A_WEB_IDENTITY_TOKEN');
    try {
        await withAssumeRoleEnv(async function() {
            process.env['AWS_ROLE_ARN'] = MOCK_ROLE_ARN;
            process.env['STS_ENDPOINT'] = MOCK_STS_ENDPOINT;
            process.env['AWS_WEB_IDENTITY_TOKEN_FILE'] = tokenFile;
            /* Without static credentials the ladder takes the web identity
               branch; withAssumeRoleEnv restores the deleted secret. */
            delete process.env['AWS_ACCESS_KEY_ID'];
            delete process.env['AWS_SECRET_ACCESS_KEY'];

            var requestSeen = false;
            globalThis.ngx.fetch = function (url, options) {
                requestSeen = true;
                if (options.method !== 'GET') {
                    throw 'Web identity must be an unsigned GET, got: ' + options.method;
                }
                if (url.indexOf('Action=AssumeRoleWithWebIdentity') < 0) {
                    throw 'Unexpected STS action in URL: ' + url;
                }
                /* Regression test for the session name default: the shell
                   entrypoint default never reached njs, so the call used
                   to send RoleSessionName=undefined. */
                if (url.indexOf('RoleSessionName=nginx-s3-gateway') < 0) {
                    throw 'Default RoleSessionName missing from URL: ' + url;
                }
                return Promise.resolve({
                    ok: true,
                    status: 200,
                    json: function () {
                        return Promise.resolve({
                            AssumeRoleWithWebIdentityResponse: {
                                AssumeRoleWithWebIdentityResult: {
                                    Credentials: {
                                        AccessKeyId: 'WEB_IDENTITY_ACCESS_KEY_ID',
                                        SecretAccessKey: 'WEB_IDENTITY_SECRET',
                                        SessionToken: 'WEB_IDENTITY_TOKEN',
                                        Expiration: '2100-01-01T00:00:00Z',
                                    },
                                },
                            },
                        });
                    },
                });
            };
            await awscred.fetchCredentials(makeExpect200Request());
            if (!requestSeen) {
                throw 'The mocked STS endpoint was never called.';
            }
            var cached = JSON.parse(
                globalThis.ngx.shared.instance_credential_cache.get(INSTANCE_CREDENTIAL_CACHE_KEY));
            if (cached.accessKeyId !== 'WEB_IDENTITY_ACCESS_KEY_ID') {
                throw 'Web identity credentials were not the ones cached: ' +
                    JSON.stringify(cached);
            }
        });
    } finally {
        removeIfExists(tokenFile);
    }
}

async function testStaticCredentialsShortCircuitWithoutRoleArn() {
    printHeader('testStaticCredentialsShortCircuitWithoutRoleArn');
    await withAssumeRoleEnv(async function() {
        globalThis.ngx.fetch = function (url) {
            throw 'No credential fetch may happen with static credentials only: ' + url;
        };
        await awscred.fetchCredentials(makeExpect200Request());
        if (globalThis.ngx.shared.instance_credential_cache.get(INSTANCE_CREDENTIAL_CACHE_KEY)) {
            throw 'Nothing may be cached in static credential mode.';
        }
        var read = awscred.readCredentials({});
        if (read.accessKeyId !== 'unit_test') {
            throw 'readCredentials must return the static credentials without a role ARN';
        }
    });
}

async function testRoleArnWithoutStaticFallsThroughToImds() {
    printHeader('testRoleArnWithoutStaticFallsThroughToImds');
    await withAssumeRoleEnv(async function() {
        process.env['AWS_ROLE_ARN'] = MOCK_ROLE_ARN;
        /* withAssumeRoleEnv restores the deleted static pair. */
        delete process.env['AWS_ACCESS_KEY_ID'];
        delete process.env['AWS_SECRET_ACCESS_KEY'];

        if (awscred._isAssumeRoleMode()) {
            throw 'AssumeRole mode must require static credentials';
        }
        /* Without static credentials the ladder falls through to the
           instance providers; proving the first IMDS request is enough
           without replicating the whole EC2 mock. */
        var firstUrl = null;
        var state = {returnedCode: null};
        globalThis.ngx.fetch = function (url) {
            if (firstUrl === null) {
                firstUrl = url;
            }
            return Promise.resolve({
                ok: false,
                status: 503,
                text: function () {
                    return Promise.resolve('unit test IMDS error');
                },
            });
        };
        await awscred.fetchCredentials(makeRecordingRequest(state));
        if (firstUrl !== IMDS_TOKEN_URL) {
            throw 'Expected fall-through to IMDS, first URL was: ' + firstUrl;
        }
    });
}

async function testIsAssumeRoleMode() {
    printHeader('testIsAssumeRoleMode');
    await withAssumeRoleEnv(async function() {
        process.env['AWS_ROLE_ARN'] = MOCK_ROLE_ARN;
        if (!awscred._isAssumeRoleMode()) {
            throw 'Expected AssumeRole mode with a role ARN and static credentials';
        }
        /* A set-but-empty ARN (bare compose pass-through key) counts as
           unset. */
        process.env['AWS_ROLE_ARN'] = '';
        if (awscred._isAssumeRoleMode()) {
            throw 'An empty AWS_ROLE_ARN must not activate AssumeRole mode';
        }
        process.env['AWS_ROLE_ARN'] = MOCK_ROLE_ARN;
        process.env['AWS_WEB_IDENTITY_TOKEN_FILE'] = '/tmp/does-not-matter';
        if (awscred._isAssumeRoleMode()) {
            throw 'Web identity must take precedence over AssumeRole mode';
        }
        /* A set-but-empty token file (bare compose pass-through key) also
           counts as unset, matching the entrypoint guards: with presence
           semantics here, the banner and njs disagreed about the active
           mode and S3 requests were silently signed with the statics. */
        process.env['AWS_WEB_IDENTITY_TOKEN_FILE'] = '';
        if (!awscred._isAssumeRoleMode()) {
            throw 'An empty AWS_WEB_IDENTITY_TOKEN_FILE must not disable AssumeRole mode';
        }
    });
}

function testParseAssumeRoleResponseRejectsEmptyElements() {
    printHeader('testParseAssumeRoleResponseRejectsEmptyElements');
    /* Regression: an empty element (<SessionToken></SessionToken>) is a
       truthy XMLNode whose $text is '', so validating the nodes rather than
       their text let empty credential fields through to the cache. */
    var emptyTokenXml =
        '<AssumeRoleResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/">' +
        '<AssumeRoleResult><Credentials>' +
        '<AccessKeyId>STS_ACCESS_KEY_ID</AccessKeyId>' +
        '<Expiration>2100-01-01T00:00:00Z</Expiration>' +
        '<SecretAccessKey>STS_SECRET_ACCESS_KEY</SecretAccessKey>' +
        '<SessionToken></SessionToken>' +
        '</Credentials></AssumeRoleResult></AssumeRoleResponse>';
    var threw = false;
    try {
        awscred._parseAssumeRoleResponse(emptyTokenXml);
    } catch (e) {
        threw = true;
    }
    if (!threw) {
        throw 'An empty SessionToken element must not parse into credentials';
    }

    var parsed = awscred._parseAssumeRoleResponse(MOCK_ASSUME_ROLE_XML_RESPONSE);
    if (parsed.accessKeyId !== 'STS_ACCESS_KEY_ID' ||
        parsed.secretAccessKey !== 'STS_SECRET_ACCESS_KEY' ||
        parsed.sessionToken !== 'STS_SESSION_TOKEN' ||
        parsed.expiration !== '2100-01-01T00:00:00Z') {
        throw 'Unexpected credentials parsed from a well-formed response: ' +
            JSON.stringify(parsed);
    }
}

async function testGetStsEndpoint() {
    printHeader('testGetStsEndpoint');
    await withAssumeRoleEnv(async function() {
        /* Custom endpoint: the signing region falls back
           AWS_REGION -> S3_REGION -> us-east-1. A custom endpoint is usually
           a private (VPC) endpoint in the bucket's region, so S3_REGION is
           the natural second choice. */
        process.env['STS_ENDPOINT'] = MOCK_STS_ENDPOINT;

        process.env['AWS_REGION'] = 'ap-southeast-2';
        process.env['S3_REGION'] = 'eu-central-1';
        var sts = awscred._getStsEndpoint();
        if (sts.endpoint !== MOCK_STS_ENDPOINT || sts.region !== 'ap-southeast-2') {
            throw 'AWS_REGION must win the signing-region fallback: ' + JSON.stringify(sts);
        }

        delete process.env['AWS_REGION'];
        sts = awscred._getStsEndpoint();
        if (sts.endpoint !== MOCK_STS_ENDPOINT || sts.region !== 'eu-central-1') {
            throw 'S3_REGION must be the second signing-region fallback: ' + JSON.stringify(sts);
        }

        delete process.env['S3_REGION'];
        sts = awscred._getStsEndpoint();
        if (sts.endpoint !== MOCK_STS_ENDPOINT || sts.region !== 'us-east-1') {
            throw 'us-east-1 must be the signing-region last resort: ' + JSON.stringify(sts);
        }

        /* Regional model: endpoint and region both derive from AWS_REGION,
           which stays REQUIRED - S3_REGION must not leak into endpoint
           derivation, which is shared with the web identity flow. */
        delete process.env['STS_ENDPOINT'];
        process.env['AWS_STS_REGIONAL_ENDPOINTS'] = 'regional';
        process.env['AWS_REGION'] = 'eu-west-1';
        sts = awscred._getStsEndpoint();
        if (sts.endpoint !== 'https://sts.eu-west-1.amazonaws.com' || sts.region !== 'eu-west-1') {
            throw 'Unexpected regional endpoint derivation: ' + JSON.stringify(sts);
        }

        delete process.env['AWS_REGION'];
        process.env['S3_REGION'] = 'eu-west-1';
        var threw = false;
        try {
            awscred._getStsEndpoint();
        } catch (e) {
            threw = true;
        }
        if (!threw) {
            throw 'The regional endpoint model must still require AWS_REGION';
        }

        /* Global model: fixed endpoint whose credential scope AWS requires
           to be us-east-1, regardless of S3_REGION. */
        delete process.env['AWS_STS_REGIONAL_ENDPOINTS'];
        sts = awscred._getStsEndpoint();
        if (sts.endpoint !== 'https://sts.amazonaws.com' || sts.region !== 'us-east-1') {
            throw 'Unexpected global endpoint resolution: ' + JSON.stringify(sts);
        }
    });
}

function testParseStsEndpointUrl() {
    printHeader('testParseStsEndpointUrl');
    var url = awscred._parseStsEndpointUrl('https://sts.amazonaws.com');
    if (url.host !== 'sts.amazonaws.com' || url.path !== '/') {
        throw 'Unexpected split of the global endpoint: ' + JSON.stringify(url);
    }
    url = awscred._parseStsEndpointUrl('http://rustfs:9000/sts/path');
    if (url.host !== 'rustfs:9000' || url.path !== '/sts/path') {
        throw 'Unexpected split of a host:port endpoint: ' + JSON.stringify(url);
    }

    /* Endpoints this parser cannot represent in the canonical request must
       be rejected with a clear configuration error instead of producing
       signatures the server can never verify. */
    var rejected = ['sts.amazonaws.com', 'ftp://sts.amazonaws.com',
        'https://my-store:9000/?sts', 'https://my-store:9000?region=x',
        'https://sts.amazonaws.com/sts#frag', 'https:///no-host',
        /* Scheme-only endpoints (e.g. a template interpolating an unset
           host variable) have an empty host too, just without the
           leading-slash shape of the case above. */
        'https://', 'http://'];
    for (var i = 0; i < rejected.length; i++) {
        var threw = false;
        try {
            awscred._parseStsEndpointUrl(rejected[i]);
        } catch (e) {
            threw = true;
        }
        if (!threw) {
            throw 'STS endpoint must be rejected: ' + rejected[i];
        }
    }
}

function testWriteInvalidCredentials() {
    printHeader('testWriteInvalidCredentials');

    let accessKeyId = process.env['AWS_ACCESS_KEY_ID'];
    let secretKey = process.env['AWS_SECRET_ACCESS_KEY'];
    delete process.env.AWS_ACCESS_KEY_ID;
    delete process.env.AWS_SECRET_ACCESS_KEY;
    try {
        let r = {
            variables: {
                cache_instance_credentials_enabled: 1,
                instance_credential_json: null
            }
        };
        let invalidCredentials = [
            null,
            {},
            {accessKeyId: 'AN_ACCESS_KEY_ID'},
            {secretAccessKey: 'A_SECRET_ACCESS_KEY'},
            {accessKeyId: undefined, secretAccessKey: undefined,
                sessionToken: undefined, expiration: undefined},
        ];
        invalidCredentials.forEach(function(credentials) {
            let threw = false;
            try {
                awscred.writeCredentials(r, credentials);
            } catch (e) {
                threw = true;
            }
            if (!threw) {
                throw 'writeCredentials accepted invalid credentials: ' +
                    JSON.stringify(credentials);
            }
        });
        if (r.variables.instance_credential_json !== null) {
            throw 'Invalid credentials were written to the credentials cache.';
        }
    } finally {
        restoreEnv('AWS_ACCESS_KEY_ID', accessKeyId);
        restoreEnv('AWS_SECRET_ACCESS_KEY', secretKey);
    }
}

/**
 * Runs fetchCredentials with ngx.fetch mocked to record the URL and the
 * Authorization header it was called with, and to answer with credentials.
 *
 * @returns {Promise<{url: string, authorization: string|undefined, host: string|undefined}>}
 */
async function fetchWithRecordingMock() {
    const recorded = {url: null, authorization: undefined, host: undefined};
    globalThis.ngx.fetch = function(url, options) {
        console.log(' fetching container credentials from ' + url);
        recorded.url = url;
        if (options && options.headers && 'Authorization' in options.headers) {
            recorded.authorization = options.headers['Authorization'].toString();
        }
        if (options && options.headers && 'Host' in options.headers) {
            recorded.host = options.headers['Host'].toString();
        }
        return Promise.resolve({
            ok: true,
            json: function() {
                return Promise.resolve(MOCK_AWS_CREDS_RESPONSE);
            },
        });
    };
    await awscred.fetchCredentials(makeExpect200Request());
    return recorded;
}

async function testContainerFullUriWithTokenFile() {
    printHeader('testContainerFullUriWithTokenFile');
    clearProviderEnv();
    const tokenFile = tempFilePath('full-uri-token-unit-test', '');
    fs.writeFileSync(tokenFile, 'A_FILE_TOKEN\n');
    process.env['AWS_CONTAINER_CREDENTIALS_FULL_URI'] = CONTAINER_CREDS_FULL_URI;
    process.env['AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE'] = tokenFile;
    /* The token file wins over the plain token, as in the SDK reference
       guide, botocore, Go and JavaScript (Java v2 prefers the plain token). */
    process.env['AWS_CONTAINER_AUTHORIZATION_TOKEN'] = 'A_PLAIN_TOKEN';

    try {
        const recorded = await fetchWithRecordingMock();
        if (recorded.url !== CONTAINER_CREDS_FULL_URI || recorded.authorization !== 'A_FILE_TOKEN') {
            throw 'Full-URI credentials were not fetched with the token file.\n' +
                `Actual:   [${recorded.url} ${recorded.authorization}]\n` +
                `Expected: [${CONTAINER_CREDS_FULL_URI} A_FILE_TOKEN]`;
        }
    } finally {
        clearProviderEnv();
        removeIfExists(tokenFile);
    }
}

async function testContainerFullUriWithPlainToken() {
    printHeader('testContainerFullUriWithPlainToken');
    clearProviderEnv();
    process.env['AWS_CONTAINER_CREDENTIALS_FULL_URI'] = CONTAINER_CREDS_FULL_URI;
    process.env['AWS_CONTAINER_AUTHORIZATION_TOKEN'] = 'A_PLAIN_TOKEN';

    try {
        const recorded = await fetchWithRecordingMock();
        if (recorded.url !== CONTAINER_CREDS_FULL_URI || recorded.authorization !== 'A_PLAIN_TOKEN') {
            throw 'Full-URI credentials were not fetched with the plain token.\n' +
                `Actual:   [${recorded.url} ${recorded.authorization}]\n` +
                `Expected: [${CONTAINER_CREDS_FULL_URI} A_PLAIN_TOKEN]`;
        }
    } finally {
        clearProviderEnv();
    }
}

async function testContainerRelativeUriWinsOverFullUri() {
    printHeader('testContainerRelativeUriWinsOverFullUri');
    clearProviderEnv();
    process.env['AWS_CONTAINER_CREDENTIALS_RELATIVE_URI'] = ECS_CREDS_RELATIVE_URI;
    process.env['AWS_CONTAINER_CREDENTIALS_FULL_URI'] = CONTAINER_CREDS_FULL_URI;

    try {
        const recorded = await fetchWithRecordingMock();
        if (recorded.url !== ECS_CREDS_URL) {
            throw 'AWS_CONTAINER_CREDENTIALS_RELATIVE_URI must win over the full URI.\n' +
                `Actual:   [${recorded.url}]\n` +
                `Expected: [${ECS_CREDS_URL}]`;
        }
    } finally {
        clearProviderEnv();
    }
}

/**
 * Runs fetchCredentials with ngx.fetch mocked to record every URL and reject,
 * and returns the URLs and the status the request was answered with.
 *
 * @returns {Promise<{urls: string[], returnedCode: number|null}>}
 */
async function fetchWithRejectingMock() {
    const urls = [];
    const state = {returnedCode: null};
    globalThis.ngx.fetch = function(url) {
        urls.push(url);
        return Promise.reject(new Error('mock endpoint refused'));
    };
    await awscred.fetchCredentials(makeRecordingRequest(state));
    return {urls: urls, returnedCode: state.returnedCode};
}

function testResolveContainerCredentialsUriChecks() {
    printHeader('testResolveContainerCredentialsUriChecks');
    clearProviderEnv();
    const allowed = [
        'https://creds.example.com/v1/credentials',
        'HTTPS://172.18.0.2:4566/creds',
        /* Container and compose service names may contain '_'. */
        'https://local_emulator:4566/creds',
        'http://127.0.0.1/creds',
        'http://127.1.2.3:9000',
        'http://127.255.255.254?x=1',
        'http://127.0.0.1/creds#fragment',
        'http://[::1]:8080/creds',
        'http://169.254.170.2/v2/credentials/abc',
        'http://169.254.170.23/v1/credentials',
        'http://[fd00:ec2::23]/v1/credentials',
        'http://[FD00:EC2::23]/v1/credentials',
        'http://localhost:8080/creds',
        'http://LOCALHOST/creds',
        'http://127.0.0.1:1/creds',
        'http://127.0.0.1:65535/creds',
    ];
    const rejected = [
        CONTAINER_CREDS_EMULATOR_URI,
        'http://creds.internal/v1/credentials',
        'http://169.254.170.2.example.com/creds',
        'http://169.254.170.2@evil.example.com/creds',
        'http://128.0.0.1/creds',
        'ftp://127.0.0.1/creds',
        'file:///etc/passwd',
        '169.254.170.2/creds',
        'http:///creds',
        'http://[]/creds',
        /* Other host names are refused over http: NGINX resolves them
           through DNS, not /etc/hosts. */
        'http://localhost.example.com/creds',
        'http://127.0.0.999/creds',
        /* NGINX refuses these ports only at fetch time. */
        'http://127.0.0.1:0/creds',
        'http://127.0.0.1:65536/creds',
        'http://127.0.0.1:99999/creds',
        'http://127.1/creds',
        /* NGINX ends the host only at ':', '/' or '?', so these would make
           it look up a DNS name under example.com. */
        'http://127.0.0.1#.example.com/creds',
        'http://169.254.170.2#.example.com:80/creds',
        'http://[::1]#.example.com/creds',
        'http://127.0.0.1\\@example.com/creds',
        'http://127.0.0.1 /creds',
        'http://127.0.0.1/creds\n',
        /* Only visible ASCII is accepted, so the entrypoint and njs agree. */
        'http://127.0.0.1/creds\u2028',
        'http://127.0.0.1/cr\u00e9ds',
        /* ngx.fetch refuses a bracketed IPv4 address. */
        'http://[127.0.0.1]:8080/creds',
        'http://[169.254.170.2]/creds',
        'https://[:]/creds',
        'https://[1.2.3.4:]/creds',
        /* NGINX's URL parser refuses '?' straight after a bracketed literal. */
        'http://[::1]?x=1',
        'http://[::1]:9000?x=1',
        /* Over http without the opt-out, '_' names are still refused. */
        'http://local_emulator:4566/creds',
    ];
    try {
        allowed.forEach(function(uri) {
            awscred._resolveContainerCredentialsUri(uri);
        });
        rejected.forEach(function(uri) {
            let threw = false;
            try {
                awscred._resolveContainerCredentialsUri(uri);
            } catch (e) {
                threw = true;
            }
            if (!threw) {
                throw `Expected the full URI to be rejected: ${uri}`;
            }
        });

        /* The opt-out lifts the host check, but not the scheme check. */
        process.env['CONTAINER_CREDENTIALS_ALLOW_ANY_HOST'] = 'true';
        awscred._resolveContainerCredentialsUri(CONTAINER_CREDS_EMULATOR_URI);
        awscred._resolveContainerCredentialsUri('http://creds.internal/v1/credentials');
        let threw;
        ['ftp://172.18.0.2/creds', 'http://172.18.0.2#.example.com/creds'].forEach(function(uri) {
            threw = false;
            try {
                awscred._resolveContainerCredentialsUri(uri);
            } catch (e) {
                threw = true;
            }
            if (!threw) {
                throw `CONTAINER_CREDENTIALS_ALLOW_ANY_HOST must keep the URI pattern check: ${uri}`;
            }
        });
        process.env['CONTAINER_CREDENTIALS_ALLOW_ANY_HOST'] = 'false';
        threw = false;
        try {
            awscred._resolveContainerCredentialsUri(CONTAINER_CREDS_EMULATOR_URI);
        } catch (e) {
            threw = true;
        }
        if (!threw) {
            throw 'CONTAINER_CREDENTIALS_ALLOW_ANY_HOST=false must keep the host check';
        }
    } finally {
        clearProviderEnv();
    }
}

async function testContainerFullUriDisallowedHostIsNotFetched() {
    printHeader('testContainerFullUriDisallowedHostIsNotFetched');
    clearProviderEnv();
    process.env['AWS_CONTAINER_CREDENTIALS_FULL_URI'] = CONTAINER_CREDS_EMULATOR_URI;
    process.env['AWS_CONTAINER_AUTHORIZATION_TOKEN'] = 'A_PLAIN_TOKEN';

    try {
        const result = await fetchWithRejectingMock();
        if (result.urls.length !== 0) {
            throw 'A full URI on a disallowed http host must not be fetched, ' +
                `but the gateway fetched: ${result.urls.join(', ')}`;
        }
        if (result.returnedCode !== 500) {
            throw 'Expected the credentials fetch to fail with 500, got: ' + result.returnedCode;
        }
    } finally {
        clearProviderEnv();
    }
}

async function testContainerFullUriIncompleteResponseIsRejected() {
    printHeader('testContainerFullUriIncompleteResponseIsRejected');
    clearProviderEnv();
    process.env['AWS_CONTAINER_CREDENTIALS_FULL_URI'] = CONTAINER_CREDS_FULL_URI;
    process.env['AWS_CONTAINER_AUTHORIZATION_TOKEN'] = 'A_PLAIN_TOKEN';
    /* Each body lacks one usable field, so none may be cached. */
    const bodies = [
        {},
        Object.assign({}, MOCK_AWS_CREDS_RESPONSE, {AccessKeyId: ''}),
        Object.assign({}, MOCK_AWS_CREDS_RESPONSE, {SecretAccessKey: undefined}),
        Object.assign({}, MOCK_AWS_CREDS_RESPONSE, {Token: 42}),
        Object.assign({}, MOCK_AWS_CREDS_RESPONSE, {Expiration: undefined}),
        Object.assign({}, MOCK_AWS_CREDS_RESPONSE, {Expiration: 'not a date'}),
        Object.assign({}, MOCK_AWS_CREDS_RESPONSE, {Expiration: '2099-13-45T99:00:00Z'}),
        Object.assign({}, MOCK_AWS_CREDS_RESPONSE, {Expiration: 'Tue, 01 Jan 2099 00:00:00 GMT'}),
        Object.assign({}, MOCK_AWS_CREDS_RESPONSE, {Expiration: '+275760-09-13T00:00:00.000Z'}),
        Object.assign({}, MOCK_AWS_CREDS_RESPONSE, {AccessKeyId: 'AN_ACCESS\nKEY_ID'}),
        Object.assign({}, MOCK_AWS_CREDS_RESPONSE, {Token: 'A SECURITY TOKEN'}),
    ];

    try {
        for (let i = 0; i < bodies.length; i++) {
            const state = {returnedCode: null};
            globalThis.ngx.fetch = function() {
                return Promise.resolve({
                    ok: true,
                    json: function() {
                        return Promise.resolve(bodies[i]);
                    },
                });
            };
            await awscred.fetchCredentials(makeRecordingRequest(state));
            if (state.returnedCode !== 500) {
                throw `Expected an incomplete response (case ${i}) to fail with 500, got: ` +
                    state.returnedCode;
            }
        }
    } finally {
        clearProviderEnv();
    }
}

function testParseRfc3339Timestamp() {
    printHeader('testParseRfc3339Timestamp');
    const valid = {
        '2026-12-10T19:00:00Z': '2026-12-10T19:00:00.000Z',
        '2026-12-10T19:00:00.123Z': '2026-12-10T19:00:00.123Z',
        '2026-12-10T19:00:00+00:00': '2026-12-10T19:00:00.000Z',
        '2026-12-10T14:00:00-05:00': '2026-12-10T19:00:00.000Z',
        '2026-12-11T00:30:00.5+05:30': '2026-12-10T19:00:00.500Z',
        '2026-12-10t19:00:00z': '2026-12-10T19:00:00.000Z',
        '2024-02-29T00:00:00Z': '2024-02-29T00:00:00.000Z',
        '2000-02-29T00:00:00Z': '2000-02-29T00:00:00.000Z',
        '2026-01-01T00:30:00+01:00': '2025-12-31T23:30:00.000Z',
        /* Date.UTC would read these years as 1950 and 1904. */
        '0050-06-01T00:00:00Z': '0050-06-01T00:00:00.000Z',
        '0004-02-29T00:00:00Z': '0004-02-29T00:00:00.000Z',
    };
    const invalid = [
        '', '2026-12-10', '2026-12-10 19:00:00Z', '2026-12-10T19:00:00',
        '2023-02-29T00:00:00Z', '1900-02-29T00:00:00Z', '2026-04-31T00:00:00Z',
        '2026-13-01T00:00:00Z', '2026-12-10T24:00:00Z',
        '2026-12-10T19:00:00+24:00', '+275760-09-13T00:00:00.000Z',
        'Tue, 01 Jan 2099 00:00:00 GMT', '2026-12-10T19:00:00Z ',
    ];
    Object.keys(valid).forEach(function(value) {
        const ms = awscred._parseRfc3339Timestamp(value);
        const actual = isNaN(ms) ? 'NaN' : new Date(ms).toISOString();
        if (actual !== valid[value]) {
            throw `Expected ${value} to parse as ${valid[value]}, got ${actual}`;
        }
    });
    invalid.forEach(function(value) {
        if (!isNaN(awscred._parseRfc3339Timestamp(value))) {
            throw `Expected ${value} to be refused as an RFC 3339 timestamp`;
        }
    });
}

async function testContainerFullUriOffsetExpirationIsNormalized() {
    printHeader('testContainerFullUriOffsetExpirationIsNormalized');
    clearProviderEnv();
    process.env['AWS_CONTAINER_CREDENTIALS_FULL_URI'] = CONTAINER_CREDS_FULL_URI;
    /* An emulator may send a numeric offset, which njs's Date.parse cannot
       read; the cached value must be one the refresh check can. */
    const body = Object.assign({}, MOCK_AWS_CREDS_RESPONSE,
        {Expiration: '2099-12-10T14:00:00-05:00'});
    globalThis.ngx.fetch = function() {
        return Promise.resolve({
            ok: true,
            json: function() {
                return Promise.resolve(body);
            },
        });
    };

    try {
        await awscred.fetchCredentials(makeExpect200Request());
        const credentials = awscred.readCredentials({});
        if (!credentials || credentials.expiration !== '2099-12-10T19:00:00.000Z') {
            throw 'Expected the offset Expiration to be cached as 2099-12-10T19:00:00.000Z, got: ' +
                (credentials ? credentials.expiration : credentials);
        }
    } finally {
        clearProviderEnv();
    }
}

async function testContainerFullUriAllowAnyHost() {
    printHeader('testContainerFullUriAllowAnyHost');
    clearProviderEnv();
    process.env['AWS_CONTAINER_CREDENTIALS_FULL_URI'] = CONTAINER_CREDS_EMULATOR_URI;
    process.env['AWS_CONTAINER_AUTHORIZATION_TOKEN'] = 'A_PLAIN_TOKEN';
    process.env['CONTAINER_CREDENTIALS_ALLOW_ANY_HOST'] = 'true';

    try {
        const recorded = await fetchWithRecordingMock();
        if (recorded.url !== CONTAINER_CREDS_EMULATOR_URI || recorded.authorization !== 'A_PLAIN_TOKEN') {
            throw 'CONTAINER_CREDENTIALS_ALLOW_ANY_HOST=true must allow an emulator full URI.\n' +
                `Actual:   [${recorded.url} ${recorded.authorization}]\n` +
                `Expected: [${CONTAINER_CREDS_EMULATOR_URI} A_PLAIN_TOKEN]`;
        }
        /* An emulator reached by a compose service name with '_'. */
        const serviceUri = 'http://local_emulator:4566/v2/credentials/example';
        if (awscred._resolveContainerCredentialsUri(serviceUri).uri !== serviceUri) {
            throw 'CONTAINER_CREDENTIALS_ALLOW_ANY_HOST=true must allow a service name with an underscore';
        }
    } finally {
        clearProviderEnv();
    }
}

async function testContainerAuthorizationTokenWithNewlineIsRejected() {
    printHeader('testContainerAuthorizationTokenWithNewlineIsRejected');
    clearProviderEnv();
    const tokenFile = tempFilePath('full-uri-crlf-token-unit-test', '');
    process.env['AWS_CONTAINER_CREDENTIALS_FULL_URI'] = CONTAINER_CREDS_FULL_URI;

    try {
        process.env['AWS_CONTAINER_AUTHORIZATION_TOKEN'] = 'A_TOKEN\r\nX-Injected: 1';
        let result = await fetchWithRejectingMock();
        if (result.urls.length !== 0 || result.returnedCode !== 500) {
            throw 'A plain token containing CR or LF must be rejected before any fetch.';
        }

        /* Only the token file's surrounding whitespace is trimmed: a newline
           inside it is still rejected. */
        delete process.env['AWS_CONTAINER_AUTHORIZATION_TOKEN'];
        fs.writeFileSync(tokenFile, 'A_TOKEN\nX-Injected: 1\n');
        process.env['AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE'] = tokenFile;
        result = await fetchWithRejectingMock();
        if (result.urls.length !== 0 || result.returnedCode !== 500) {
            throw 'A token file containing an inner newline must be rejected before any fetch.';
        }
    } finally {
        clearProviderEnv();
        removeIfExists(tokenFile);
    }
}

async function testContainerEmptyFullUriIsUnset() {
    printHeader('testContainerEmptyFullUriIsUnset');
    clearProviderEnv();
    /* A bare compose pass-through key leaves the variable set but empty; it
       must not select the full-URI provider, so the gateway falls through to
       IMDS as before. */
    process.env['AWS_CONTAINER_CREDENTIALS_FULL_URI'] = '';
    process.env['AWS_CONTAINER_AUTHORIZATION_TOKEN'] = 'A_PLAIN_TOKEN';

    try {
        const result = await fetchWithRejectingMock();
        if (result.urls.length === 0 || result.urls[0].indexOf('http://169.254.169.254/') !== 0) {
            throw 'An empty AWS_CONTAINER_CREDENTIALS_FULL_URI must fall through to IMDS.\n' +
                `Fetched: [${result.urls.join(', ')}]`;
        }
    } finally {
        clearProviderEnv();
    }
}

function testResolveContainerCredentialsUriTarget() {
    printHeader('testResolveContainerCredentialsUriTarget');
    clearProviderEnv();
    const cases = [
        /* The AWS IoT Greengrass token exchange service URI shape. */
        ['http://localhost:2016/2016-11-01/credentialprovider/',
            'http://127.0.0.1:2016/2016-11-01/credentialprovider/', 'localhost:2016'],
        ['http://LocalHost/creds', 'http://127.0.0.1/creds', 'LocalHost'],
        ['http://127.0.0.1:8080/creds?x=1#fragment', 'http://127.0.0.1:8080/creds?x=1', undefined],
        ['http://[fd00:ec2::23]/v1/credentials', 'http://[fd00:ec2::23]/v1/credentials', undefined],
        /* https keeps the host name, so the certificate still matches it. */
        ['https://localhost:8443/creds', 'https://localhost:8443/creds', undefined],
    ];
    try {
        cases.forEach(function(c) {
            const target = awscred._resolveContainerCredentialsUri(c[0]);
            if (target.uri !== c[1] || target.host !== c[2]) {
                throw `Unexpected fetch target for ${c[0]}.\n` +
                    `Actual:   [${target.uri} ${target.host}]\n` +
                    `Expected: [${c[1]} ${c[2]}]`;
            }
        });
    } finally {
        clearProviderEnv();
    }
}

async function testContainerFullUriLocalhostFetchesLoopback() {
    printHeader('testContainerFullUriLocalhostFetchesLoopback');
    clearProviderEnv();
    process.env['AWS_CONTAINER_CREDENTIALS_FULL_URI'] = 'http://localhost:2016/2016-11-01/credentialprovider/';
    process.env['AWS_CONTAINER_AUTHORIZATION_TOKEN'] = 'A_PLAIN_TOKEN';

    try {
        const recorded = await fetchWithRecordingMock();
        if (recorded.url !== 'http://127.0.0.1:2016/2016-11-01/credentialprovider/' ||
            recorded.host !== 'localhost:2016' || recorded.authorization !== 'A_PLAIN_TOKEN') {
            throw 'A plain-http localhost full URI must be fetched from 127.0.0.1 with its Host header.\n' +
                `Actual: [${recorded.url} ${recorded.host} ${recorded.authorization}]`;
        }
    } finally {
        clearProviderEnv();
    }
}

async function testContainerEmptyTokenFileFallsBackToPlainToken() {
    printHeader('testContainerEmptyTokenFileFallsBackToPlainToken');
    clearProviderEnv();
    process.env['AWS_CONTAINER_CREDENTIALS_FULL_URI'] = CONTAINER_CREDS_FULL_URI;
    process.env['AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE'] = '';
    process.env['AWS_CONTAINER_AUTHORIZATION_TOKEN'] = 'A_PLAIN_TOKEN';

    try {
        const recorded = await fetchWithRecordingMock();
        if (recorded.url !== CONTAINER_CREDS_FULL_URI || recorded.authorization !== 'A_PLAIN_TOKEN') {
            throw 'An empty AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE must fall back to the plain token.\n' +
                `Actual: [${recorded.url} ${recorded.authorization}]`;
        }
    } finally {
        clearProviderEnv();
    }
}

async function testContainerBlankTokenFileSendsNoAuthorization() {
    printHeader('testContainerBlankTokenFileSendsNoAuthorization');
    clearProviderEnv();
    const tokenFile = tempFilePath('full-uri-blank-token-unit-test', '');
    fs.writeFileSync(tokenFile, ' \n');
    process.env['AWS_CONTAINER_CREDENTIALS_FULL_URI'] = CONTAINER_CREDS_FULL_URI;
    process.env['AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE'] = tokenFile;

    try {
        const recorded = await fetchWithRecordingMock();
        if (recorded.url !== CONTAINER_CREDS_FULL_URI || recorded.authorization !== undefined) {
            throw 'A blank token file must not send an Authorization header.\n' +
                `Actual: [${recorded.url} ${recorded.authorization}]`;
        }
    } finally {
        clearProviderEnv();
        removeIfExists(tokenFile);
    }
}

async function testContainerBlankPlainTokenSendsNoAuthorization() {
    printHeader('testContainerBlankPlainTokenSendsNoAuthorization');
    clearProviderEnv();
    process.env['AWS_CONTAINER_CREDENTIALS_FULL_URI'] = CONTAINER_CREDS_FULL_URI;
    process.env['AWS_CONTAINER_AUTHORIZATION_TOKEN'] = '   ';

    try {
        const recorded = await fetchWithRecordingMock();
        if (recorded.url !== CONTAINER_CREDS_FULL_URI || recorded.authorization !== undefined) {
            throw 'A blank AWS_CONTAINER_AUTHORIZATION_TOKEN must not send an Authorization header.\n' +
                `Actual: [${recorded.url} ${recorded.authorization}]`;
        }
    } finally {
        clearProviderEnv();
    }
}

async function test() {
    await testEc2CredentialRetrieval();
    await testEcsCredentialRetrieval();
    await testFetchCredentialsRefreshesExpiredCache();
    await testFetchCredentialsUsesFreshCache();
    await testFetchCredentialsInMarginElectsSingleRefresher();
    await testFetchCredentialsInMarginServesCachedWhenLockHeld();
    await testFetchCredentialsExpiredCacheBypassesLock();
    await testFetchCredentialsColdStartIgnoresLock();
    await testFetchCredentialsNumericEpochExpirationInMargin();
    await testFetchCredentialsNaNExpirationRefetches();
    await testFetchCredentialsInMarginHolderFailureServesCached();
    await testFetchCredentialsColdStartFailureStill500s();
    await testFetchCredentialsInMarginKeyValStoreUsesLock();
    testTryAcquireCredentialRefreshLock();
    await testEKSPodIdentityCredentialRetrieval();
    await testEKSPodIdentityCredentialRetrievalNon200Response();
    await testContainerFullUriWithTokenFile();
    await testContainerFullUriWithPlainToken();
    await testContainerRelativeUriWinsOverFullUri();
    testResolveContainerCredentialsUriChecks();
    await testContainerFullUriDisallowedHostIsNotFetched();
    await testContainerFullUriAllowAnyHost();
    await testContainerFullUriIncompleteResponseIsRejected();
    testParseRfc3339Timestamp();
    await testContainerFullUriOffsetExpirationIsNormalized();
    await testContainerAuthorizationTokenWithNewlineIsRejected();
    await testContainerEmptyFullUriIsUnset();
    testResolveContainerCredentialsUriTarget();
    await testContainerFullUriLocalhostFetchesLoopback();
    await testContainerEmptyTokenFileFallsBackToPlainToken();
    await testContainerBlankTokenFileSendsNoAuthorization();
    await testContainerBlankPlainTokenSendsNoAuthorization();
    await testEc2CredentialRetrievalNon200Response();
    await testEc2CredentialRetrievalIMDSv1Fallback();
    await testEc2CredentialRetrievalIMDSv1FallbackOnTokenError();
    await testEc2CredentialRetrievalTokenEndpointTransientError();
    await testEc2CredentialRetrievalIMDSv1FallbackDisabled();
    await testWebIdentityCredentialRetrievalNon200Response();
    await testAssumeRoleCredentialRetrieval();
    await testAssumeRoleCredentialRetrievalNon200Response();
    await testAssumeRoleCredentialRetrievalMalformedResponse();
    await testAssumeRoleStsRegionalEndpoint();
    await testAssumeRoleSessionNameFromEnv();
    await testWebIdentityTokenFileDisablesAssumeRole();
    await testWebIdentityDefaultRoleSessionName();
    await testStaticCredentialsShortCircuitWithoutRoleArn();
    await testRoleArnWithoutStaticFallsThroughToImds();
    await testIsAssumeRoleMode();
    await testGetStsEndpoint();
    testParseAssumeRoleResponseRejectsEmptyElements();
    testParseStsEndpointUrl();
    testReadCredentialsWithAccessSecretKeyAndSessionTokenSet();
    testReadCredentialsFromFiles();
    testReadCredentialsWithoutSessionTokenFile();
    testReadCredentialsPrefersEnvVarOverFile();
    testReadAndWriteCredentialsFromSharedDict();
    testReadCredentialsFromEmptySharedDict();
    testReadCredentialsFromMalformedSharedDict();
    testReadAndWriteCredentialsFromKeyValStore();
    testWriteInvalidCredentials();
}

function printHeader(testName) {
    console.log(`\n## ${testName}`);
}

test();
console.log('Finished unit tests for awscredentials.js');
