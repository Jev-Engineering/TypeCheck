import { existsSync } from 'node:fs';
import { isIP, isIPv6 } from 'node:net';
import { AppError, assert, snowflake } from '../shared/domain.js';
import {
    DEFAULT_JEV_MODEL,
    isJevGateway,
    isJevRegion,
    isKnownJevModel,
    openRouterModelId,
    type JevGateway,
    type JevRegion,
} from '../shared/jev-models.js';
export interface Config {
    port: number;
    production: boolean;
    publicOrigin: string;
    clientId: string;
    clientSecret: string;
    botToken: string;
    databaseUrl: string;
    masterKey: string;
    objectDir: string;
    model: string;
    jevRegion?: JevRegion;
    jevGateway?: JevGateway;
    jevZstd?: boolean;
    apiOnly: boolean;
    enforcementApproved?: boolean;
    migrateOnStart?: boolean;
    databaseTls?: { ca?: string; servername?: string };
    trustProxyHops?: number;
}
// GoDaddy Node.js Hosting rebuilds the app directory on every deploy; only its Private Storage
// mount (/private) survives. Reference images, the storage marker and backups belong there.
export const defaultObjectDir = (hasPrivateStorage = existsSync('/private')) => hasPrivateStorage ? '/private/objects' : './objects';
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
    const production = env.NODE_ENV === 'production';
    const port = Number(env.PORT ?? 3000);
    assert(Number.isInteger(port) && port > 0 && port < 65536, 'invalid_port');
    const required = (k: string) => { const v = env[k]; assert(v && !v.includes('REPLACE_'), `missing_${k}`); return v; };
    const rawOrigin = required('PUBLIC_ORIGIN');
    let parsedOrigin: URL;
    try {
        parsedOrigin = new URL(rawOrigin);
    }
    catch {
        throw new AppError('invalid_public_origin');
    }
    assert((parsedOrigin.protocol === 'https:' || parsedOrigin.protocol === 'http:') && !parsedOrigin.username && !parsedOrigin.password, 'invalid_public_origin');
    assert(!production || parsedOrigin.protocol === 'https:', 'production_requires_https');
    const publicOrigin = parsedOrigin.origin;
    assert(publicOrigin !== 'null' && (publicOrigin.startsWith('https://') || publicOrigin.startsWith('http://')), 'invalid_public_origin');
    const rawTrustProxyHops = env.TRUST_PROXY_HOPS;
    let trustProxyHops = 0;
    if (rawTrustProxyHops !== undefined && rawTrustProxyHops !== '') {
        assert(/^\d+$/.test(rawTrustProxyHops), 'invalid_TRUST_PROXY_HOPS');
        trustProxyHops = Number(rawTrustProxyHops);
        assert(Number.isInteger(trustProxyHops) && trustProxyHops >= 0 && trustProxyHops <= 10, 'invalid_TRUST_PROXY_HOPS');
    }
    const clientId = required('DISCORD_CLIENT_ID');
    assert(snowflake(clientId), 'invalid_client_id');
    const model = env.JEV_MODEL ?? DEFAULT_JEV_MODEL;
    assert(/^jev-\d+\.\d+\.\d+$/.test(model), 'pin_versioned_jev_model');
    assert(isKnownJevModel(model), 'unsupported_jev_model');
    let jevRegion: JevRegion = 'global';
    if (env.JEV_REGION !== undefined && env.JEV_REGION !== '') {
        assert(isJevRegion(env.JEV_REGION), 'invalid_JEV_REGION');
        jevRegion = env.JEV_REGION;
    }
    let jevGateway: JevGateway = 'typesafe';
    if (env.JEV_GATEWAY !== undefined && env.JEV_GATEWAY !== '') {
        assert(isJevGateway(env.JEV_GATEWAY), 'invalid_JEV_GATEWAY');
        jevGateway = env.JEV_GATEWAY;
    }
    if (jevGateway === 'openrouter') {
        assert(jevRegion === 'global', 'openrouter_us_region_unsupported');
        assert(openRouterModelId(model) !== null, 'openrouter_model_unsupported');
    }
    let jevZstd = true;
    if (env.JEV_ZSTD !== undefined && env.JEV_ZSTD !== '') {
        assert(['0', '1', 'true', 'false'].includes(env.JEV_ZSTD), 'invalid_JEV_ZSTD');
        jevZstd = env.JEV_ZSTD === '1' || env.JEV_ZSTD === 'true';
    }
    assert(!(production && env.API_ONLY === '1'), 'api_only_is_development_only');
    const database = databaseConfig(env);
    return { port, production, publicOrigin, clientId, clientSecret: required('DISCORD_CLIENT_SECRET'), botToken: required('DISCORD_BOT_TOKEN'), databaseUrl: database.url, databaseTls: database.tls, migrateOnStart: env.MIGRATE_ON_START === '1', masterKey: required('CREDENTIAL_MASTER_KEY'), objectDir: env.OBJECT_DIR ?? defaultObjectDir(), model, jevRegion, jevGateway, jevZstd, apiOnly: env.API_ONLY === '1', enforcementApproved: env.ACCEPTANCE_APPROVED === '1', trustProxyHops };
}

// Zone IDs (fe80::1%eth0, or %25eth0 in URL form) name an interface on one machine. Node's isIPv6()
// accepts them but a connection URL cannot carry them, so they are refused as an invalid host here.
const isUnscopedIPv6 = (host: string) => isIPv6(host) && !host.includes('%');

export function databaseConfig(env: NodeJS.ProcessEnv = process.env): { url: string; tls?: { ca?: string; servername?: string } } {
    let url = env.DATABASE_URL;
    if (!url) {
        const required = (key: string) => { const value = env[key]; assert(value && !value.includes('REPLACE_'), `missing_${key}`); return value; };
        const rawHost = required('DB_HOST');
        const bracketed = rawHost.startsWith('[') && rawHost.endsWith(']') ? rawHost.slice(1, -1) : null;
        let urlHost: string;
        if (bracketed !== null) {
            assert(isUnscopedIPv6(bracketed), 'invalid_DB_HOST');
            urlHost = `[${bracketed}]`;
        }
        else if (isUnscopedIPv6(rawHost)) {
            urlHost = `[${rawHost}]`;
        }
        else {
            assert(/^[a-zA-Z0-9.\-]+$/.test(rawHost), 'invalid_DB_HOST');
            urlHost = rawHost;
        }
        const port = Number(env.DB_PORT ?? 3306);
        assert(Number.isInteger(port) && port > 0 && port < 65536, 'invalid_DB_PORT');
        url = `mysql://${encodeURIComponent(required('DB_USER'))}:${encodeURIComponent(required('DB_PASSWORD'))}@${urlHost}:${port}/${encodeURIComponent(required('DB_NAME'))}`;
    }
    assert(!url.includes('REPLACE_'), 'missing_DATABASE_URL');
    assert(['mysql:', 'postgres:', 'postgresql:'].includes(url.split(':')[0] + ':'), 'invalid_database_scheme');
    assert(env.DB_SSL === undefined || ['0', '1'].includes(env.DB_SSL), 'invalid_DB_SSL');
    // For a server whose certificate names another host than the one it is reached by. Setting it turns TLS on by itself:
    // DB_SSL=1 would also reach releases that ignore the name and would then refuse the certificate.
    const servername = env.DB_SSL_SERVERNAME || undefined;
    if (servername !== undefined) {
        assert(url.startsWith('mysql:'), 'DB_SSL_SERVERNAME_requires_mysql');
        assert(env.DB_SSL !== '0', 'DB_SSL_SERVERNAME_conflicts_with_DB_SSL');
        assert(servername.length <= 253 && !isIP(servername) && /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(servername), 'invalid_DB_SSL_SERVERNAME');
    }
    const enabled = env.DB_SSL === '1' || servername !== undefined;
    assert(!env.DB_SSL_CA || enabled, 'DB_SSL_CA_requires_DB_SSL');
    return { url, tls: enabled ? { ca: env.DB_SSL_CA, ...(servername === undefined ? {} : { servername }) } : undefined };
}
