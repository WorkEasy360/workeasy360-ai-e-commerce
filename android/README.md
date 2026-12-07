# WorkEasy Commerce admin: Android app

A Trusted Web Activity that opens https://commerce-admin.workeasy360.com in Chrome.
The **Android app** workflow (`.github/workflows/android.yml`) builds the APK and keeps
it as a run artifact.

## Signing

Release builds are signed with the permanent key (PKCS12, alias `commerce-admin`) from
these repository secrets: `ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD`,
`ANDROID_KEY_ALIAS`, `ANDROID_KEY_PASSWORD`. The key itself is never in this repository.

Its certificate SHA-256 is published in `apps/admin/public/.well-known/assetlinks.json`,
which lets Chrome open the app without an address bar. If the key ever changes, update
that file too, or the app falls back to showing an address bar.
