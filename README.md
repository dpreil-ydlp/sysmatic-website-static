# Sysmatic static site

## Release and rollback

Build the site, merge retained assets, and run the local checks before a release:

```sh
python3 /Users/davidpreil/.t3/scratch/2026-10-24-check-out-sysmatic-ai-and-7688c64f/tools/build.py /tmp/sysmatic-dist
node scripts/merge-assets.mjs /tmp/sysmatic-dist
npm test
HOST=0.0.0.0 PORT=58232 npm start
python3 /Users/davidpreil/.t3/scratch/2026-10-24-check-out-sysmatic-ai-and-7688c64f/tools/check.py dist http://localhost:58232 /Users/davidpreil/.t3/scratch/2026-10-24-check-out-sysmatic-ai-and-7688c64f/ref/pages
python3 /Users/davidpreil/.t3/scratch/2026-10-24-check-out-sysmatic-ai-and-7688c64f/tools/check_cases.py http://localhost:58232
CASE_LIST_URL=http://localhost:58232/case-studies/ python3 /Users/davidpreil/.t3/scratch/2026-10-24-check-out-sysmatic-ai-and-7688c64f/tools/check_case_list.py
python3 /Users/davidpreil/.t3/scratch/2026-10-24-check-out-sysmatic-ai-and-7688c64f/tools/check_reveal.py http://localhost:58232
```

Commit and push the release branch, then create a manual DigitalOcean deployment for the configured app.

To roll back, extract the previous release's HTML and files, merge that dist into the current checkout, then commit and deploy it:

```sh
mkdir -p /tmp/sysmatic-rollback
git archive <previous-release-commit> dist | tar -x -C /tmp/sysmatic-rollback
node scripts/merge-assets.mjs /tmp/sysmatic-rollback/dist
npm test
git add dist assets-manifest.json
git commit -m "Restore previous site HTML with retained assets"
git push origin main
```

Deploy the new commit through DigitalOcean's manual deployment action. This forward release keeps hashed assets referenced by the previous 30 days of releases; using DigitalOcean's older deployment can drop newer assets.
