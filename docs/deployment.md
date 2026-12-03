# Deployment (AWS)

WorkEasy Commerce runs on the **shared WorkEasy360 host** `shared-1` in Mumbai (ap-south-1), next to the other WorkEasy360 products, and is deployed the way the platform deploys every product. The host, its gateway, the Cloudflare Tunnel, the roles and the SSM documents are defined in **WorkEasy360/workeasy360-infrastructure** (Terraform); this repository only builds the image and asks for a deploy.

- **Addresses:** admin `https://commerce-admin.workeasy360.com`, storefront `https://commerce.workeasy360.com` (`shop.workeasy360.com` redirects there). No inbound port is open on the host: traffic arrives through Cloudflare and the tunnel, and there is no SSH.
- **On the host:** Docker Compose project `we-commerce` (postgres, migrate, api, worker, admin, storefront) under `/srv/workeasy360/projects/commerce/`: `releases/<UTC time>-<commit>/` (rendered `compose.yml`, `images.env`, `manifest.yaml`), `current` (the live release) and `secrets/`.
- **Settings:** SSM Parameter Store `/we360/prod/commerce/{app,db,files}/*`, written to `secrets/app.env` and `secrets/db.env` at every deploy. Change a setting there, then redeploy. (The Secrets Manager secret `workeasy-commerce/production/env` belonged to the old Singapore server and is not read.)
- **Product manifest:** `/srv/workeasy360/platform/product-manifests/commerce.yaml` (services, routes, health checks, `strategy: recreate`, `autoRollback`, `preDeployBackup`), owned by the infrastructure repository.

## How a release goes out

1. **CI** (`.github/workflows/ci.yml`) runs on every push: lint, typecheck, tests, build, bundle checks, the accessibility audit and the page budgets.
2. When CI passes on `main`, **Deploy to AWS** (`.github/workflows/deploy-aws.yml`) runs automatically:
   - **build:** signs in to AWS with a short-lived GitHub OpenID Connect token as `we360-commerce-ci-push` (trusted for this repository's `main` only; may push only to ECR `workeasy360/commerce/app`), then builds and pushes `workeasy360/commerce/app:<commit>-amd64` (skipped if that commit is already there);
   - **deploy:** in the GitHub environment `production`, signs in as `we360-commerce-deploy` (trusted for that environment only; may run only `WE360-Deploy-commerce` and `WE360-Rollback-commerce` on the `shared-1` host) and runs `WE360-Deploy-commerce` with the image's **digest**;
   - on the host, `/srv/workeasy360/platform/scripts/deploy-project.sh` accepts only Commerce ECR digests, backs up the database, runs migrations (`migrate`), starts the new release, checks its health through the gateway, and **puts the previous release back** if it isn't healthy;
   - finally the workflow checks `https://commerce-admin.workeasy360.com/healthz` and `https://commerce.workeasy360.com/healthz` from outside.

No AWS keys, no SSH key and no repository variables are stored in GitHub.

**Migrations are not reverted by a rollback.** They must stay backward compatible (add first, remove in a later release).

### Rollback and the release log

- **Roll back:** run the SSM document `WE360-Rollback-commerce` on the `shared-1` host (`aws ssm send-command --document-name WE360-Rollback-commerce --targets Key=tag:we360:host,Values=shared-1 --region ap-south-1`). It restores the previous release's images and settings, without migrations, and touches no other product.
- **Release log:** `/var/log/we360/deployments.jsonl` on the host (one line per deploy or rollback: status, commit, release, previous release); the last 10 releases are kept under `releases/`.
- **Check without changing anything:** `/srv/workeasy360/platform/scripts/verify-deployment.sh --project commerce --public`.

### GitHub setup (once, by a repository admin)

- The `production` environment is created by the first deploy. Restrict it to `main`: Settings → Environments → production → Deployment branches → Selected branches → `main`. No reviewers: every green `main` deploys.
- The old SSH settings are no longer used: delete the variable `DOMAIN` and the secrets `EC2_HOST`, `EC2_KNOWN_HOSTS`, `EC2_SSH_KEY` and `EC2_USER`.

## Retired: the first Singapore server

Until December 2026 the app ran on its own EC2 server in Singapore (ap-southeast-1) with Caddy, deployed over SSH with `infra/aws/deploy.sh`. That server is gone and its address now belongs to someone else. `infra/aws/` (`deploy.sh`, `docker-compose.yml`, `Caddyfile`, `ec2-setup-ubuntu.sh`, `env.example`, `new-secrets.sh`, `iam/`) and the sections below describe that setup and are kept for reference only.

## Database isolation (written for the Singapore server's shared Aurora cluster)

This app owns exactly one database, `workeasy_commerce`, and four roles: `wec_owner`, `wec_api`, `wec_worker` and `wec_public`. Role names are global to a PostgreSQL cluster, so they carry the app's own prefix. They never collide with other Workeasy360 apps, such as the form builder's `workeasy_*` roles.

- **Setup changes only what it created.** It marks its roles and database with a comment. It refuses to alter any role or database without that mark, even one with the same name. A test checks this.
- **Other apps' roles can't connect.** `CONNECT` on `workeasy_commerce` is revoked from everyone except the four `wec_*` roles.
- **Runtime roles stay powerless.** They can't create databases or roles, and row-level security always applies to them.
- **The master user is needed only once.** It is used for the first deploy, when the database and roles are created, and later only to change a role password. Remove it from the secret afterwards.
- **Connections are verified.** They use TLS with the cluster's certificate checked (`sslmode=verify-full`, using Amazon's RDS CA bundle).
- **Any recent PostgreSQL works.** Aurora PostgreSQL 13 or later is fine; on versions before 18, `uuidv7()` is provided by the app.

## One-time AWS setup (the retired Singapore server)

The examples use `ap-south-1` (Mumbai). Use your region throughout.

1. **EC2:**
   - Ubuntu 24.04, `t3.large` (8 GB), 40 GB gp3 disk.
   - An Elastic IP attached.
   - Security group:
     - 80 and 443 from anywhere;
     - 22 from your IP only.
   - Run `sudo bash ec2-setup-ubuntu.sh` once.
2. **Database access:**
   - Same region and VPC as the server: in the database's security group, allow port 5432 from the EC2 server's security group.
   - Another region (the current setup: server in Singapore, database in Stockholm): allow port 5432 from the server's Elastic IP only (`/32`), never from anywhere. Expect slower pages, since every query crosses regions. Moving the server into the database's region removes that.
   - Nothing else changes on the database server.
3. **S3:**
   - Create three private buckets: quarantine, media and exports. Example: `workeasy-commerce-media-<account-id>`.
   - Block public access on all three.
   - Apply `iam/tls-only-bucket-policy.json` to each, with the bucket name filled in.
   - Set `iam/quarantine-cors.json` as the quarantine bucket's CORS, with the admin address filled in.
4. **IAM role for the server:**
   - Create a role for EC2 with `iam/instance-policy.json`, filling in the bucket names, region and account ID.
   - Attach it to the instance.
   - The app then reaches S3 and Secrets Manager with no stored keys.
5. **SES:**
   - Verify the `workeasy360.com` domain (DKIM records).
   - Request production access, so mail reaches any address.
   - Create SMTP credentials.
6. **Settings secret:**
   - Run `bash infra/aws/new-secrets.sh` for fresh passwords and keys.
   - Fill in a copy of `infra/aws/env.example`.
   - Store it as the secret `workeasy-commerce/production/env`, in the server's region.

## To do before real launch

Shortcuts taken for the first deploy, to tighten later:

- **Quarantine bucket CORS allows uploads from any website** (`"AllowedOrigins": ["*"]`). Uploads still need a short-lived signed link that only the app issues, so this is safe for testing. Before launch, restrict it to the admin address: `infra/aws/iam/quarantine-cors.json`, with `ADMIN_DOMAIN` filled in. Change it again whenever the admin address changes, for example when moving from sslip.io to the real domain.

## Accessibility and performance checks

Both checks run against a running stack. CI runs them against the production build.

```sh
pnpm check:a11y [--out dir]          # axe (WCAG 2.2 AA) on every admin module and storefront page
pnpm check:budgets --store <slug>    # gzipped JavaScript per page, against production servers
```

Budgets:
- storefront pages: 200 KB;
- admin pages: 250 KB.
