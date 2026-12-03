# WorkEasy360 single sign-on

The merchant admin signs people in through WorkEasy360 Accounts (OpenID Connect: authorization code + PKCE,
`private_key_jwt`). Email and password sign-in stays available, so the product registers as `sso_optional`.

## Register the product (WorkEasy360 Super Admin)

| Field | Value |
|---|---|
| Product code | `ai_commerce` (must equal `OIDC_PRODUCT_CODE`) |
| Launch URL | `https://commerce.workeasy360.com/auth/login` (WorkEasy360 adds `?organization=<uuid>`) |
| Redirect URI | `https://commerce.workeasy360.com/auth/callback` |
| Back-channel logout URI | `https://commerce.workeasy360.com/auth/backchannel-logout` |
| Post-logout redirect URI | `https://commerce.workeasy360.com/` |
| Sign-in mode | `sso_optional`, login URL `https://commerce.workeasy360.com/` |
| Scopes | `openid email profile organization` |

## Connect it

1. Make a key pair; keep the private half in the secret manager only:
   `openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -out workeasy360-sso.pem`
   `openssl pkey -in workeasy360-sso.pem -pubout -out workeasy360-sso.pub.pem`
2. On the platform host: `python manage.py connect_product_sso` with the product code, the URIs above and
   `workeasy360-sso.pub.pem`. It prints the issuer, client id and credential id.
3. Deploy the API with:

```
OIDC_ISSUER_URL=https://accounts.workeasy360.com
OIDC_CLIENT_ID=<client id>
OIDC_PRIVATE_KEY_FILE=/run/secrets/workeasy360-sso.pem
OIDC_KEY_ID=<credential id>
OIDC_SCOPES=openid email profile organization
OIDC_PRODUCT_CODE=ai_commerce
ADMIN_PUBLIC_URL=https://commerce.workeasy360.com
```

## What the API checks

- ID token: issuer, audience, signature, expiry, nonce and PKCE (openid-client), plus `product_code` and
  `organization_id` when `OIDC_PRODUCT_CODE` is set.
- Users are linked on `(issuer, sub)`, never by email.
- `POST /auth/backchannel-logout`: verifies the logout token (signature from the provider's key set, `typ`,
  `iss`, `aud`, `iat`, `jti`, `events`, `sub`, no `nonce`) and revokes every session of that person.
