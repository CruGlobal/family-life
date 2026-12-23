# family-life

Syncs FamilyLife WTR (Weekend to Remember) event registrations from ERT (Event Registration Tool) to Salesforce
`Staging_Involvement__c`. A Cru application that runs on AWS Lambda, deployed with the
[aws/lambda/app](https://github.com/CruGlobal/cru-terraform-modules/blob/main/aws/lambda/app/README.md) Terraform module.

## Usage
The app uses TypeScript and esbuild to bundle the code into a single file. See [AGENTS.md](./AGENTS.md) for commands,
architecture and business rules.

## Deploying
This app is on Cru's **Pipeline v2**: the image is built **once** from `main` and the same artifact is promoted through
environments. Merging to `main` deploys nothing. [pipeline-v2.yml](./.github/workflows/pipeline-v2.yml) runs nightly
(05:00 UTC) and on manual dispatch (`cru app build -n family-life`). Each build runs `build.sh` to make a candidate
image, which deploys to stage on its own. Promote it to production with `cru app promote -n family-life` (Okta sign-in
through the deploy gate) and roll back with `cru app rollback -n family-life <release>`. Check what is running with
`cru app status -n family-life`. See [AGENTS.md](./AGENTS.md#how-this-app-ships) for the full flow.

## Infrastructure
The Terraform is in `CruGlobal/cru-terraform` under `applications/family-life/`. It creates the function, its schedule, its
settings and the permissions GitHub uses to build and deploy it.
