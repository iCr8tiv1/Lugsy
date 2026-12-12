import { describe, expect, it } from 'vitest';
import { exportJWK, generateKeyPair, SignJWT, UnsecuredJWT } from 'jose';
import { createJwtVerifier } from '../src/index';

const issuer = 'https://auth.example.test/auth/v1';
const audience = 'authenticated';
const sub = '0190a000-0000-7000-8000-0000000000aa';
const secret = 'x'.repeat(40);

const { privateKey, publicKey } = await generateKeyPair('ES256');
const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'ES256', use: 'sig' };
const other = await generateKeyPair('ES256');

const sign = (claims: Record<string, unknown> = {}, opts: { key?: CryptoKey; exp?: string; iss?: string; aud?: string } = {}) =>
  new SignJWT({ email: 'tess@example.test', role: 'authenticated', ...claims })
    .setProtectedHeader({ alg: 'ES256', kid: 'k1' })
    .setIssuer(opts.iss ?? issuer)
    .setAudience(opts.aud ?? audience)
    .setIssuedAt()
    .setExpirationTime(opts.exp ?? '5m')
    .sign(opts.key ?? privateKey);

const verifier = createJwtVerifier({ issuer, audience, jwks: { keys: [jwk] } });

describe('JWT identity verifier', () => {
  it('accepts a valid token and returns the user id and email, verified only when the issuer says so', async () => {
    expect(await verifier.verify(await sign({ sub }))).toEqual({ userId: sub, email: 'tess@example.test', emailVerified: false });
    expect(await verifier.verify(await sign({ sub, email: 'Tess@Example.test', user_metadata: { email_verified: true } }))).toEqual({ userId: sub, email: 'tess@example.test', emailVerified: true });
    expect(await verifier.verify(await sign({ sub, email_verified: true }))).toEqual({ userId: sub, email: 'tess@example.test', emailVerified: true });
  });

  it.each([
    ['expired', async () => sign({ sub }, { exp: '-5m' })],
    ['wrong issuer', async () => sign({ sub }, { iss: 'https://evil.test' })],
    ['wrong audience', async () => sign({ sub }, { aud: 'anon' })],
    ['signed by another key', async () => sign({ sub }, { key: other.privateKey })],
    ['no subject (an anonymous key)', async () => sign({})],
    ['a subject that is not a UUID', async () => sign({ sub: 'service_role' })],
    ['unsigned (alg none)', async () => new UnsecuredJWT({ sub }).setIssuer(issuer).setAudience(audience).setExpirationTime('5m').encode()],
    ['garbage', async () => 'not.a.token'],
  ])('rejects a token that is %s', async (_label, make) => {
    expect(await verifier.verify(await make())).toBeNull();
  });

  it('refuses a shared-secret token when public keys are configured', async () => {
    const hs = await new SignJWT({ sub }).setProtectedHeader({ alg: 'HS256' }).setIssuer(issuer).setAudience(audience).setExpirationTime('5m').sign(new TextEncoder().encode(secret));
    expect(await verifier.verify(hs)).toBeNull();
  });

  it('supports a shared secret (legacy issuers) and only HS256 with it', async () => {
    const v = createJwtVerifier({ issuer, audience, secret });
    const hs = await new SignJWT({ sub }).setProtectedHeader({ alg: 'HS256' }).setIssuer(issuer).setAudience(audience).setExpirationTime('5m').sign(new TextEncoder().encode(secret));
    expect(await v.verify(hs)).toEqual({ userId: sub, email: null, emailVerified: false });
    expect(await v.verify(await sign({ sub }))).toBeNull();
    expect(() => createJwtVerifier({ issuer, audience, secret: 'short' })).toThrow();
  });
});
