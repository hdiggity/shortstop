# Security

Shortstop's code is public. The logins and keys for the data feeds it reads are not, and never enter this
repository.

## Where keys live

- **In the repo: names only.** A source manifest names the environment variable its key goes in
  (`access.env`), and a URL shows it as a placeholder such as `{THE_ODDS_API_KEY}`. `.env.example` lists the names.
- **On the machine that deploys:** `.env`, mode 600, ignored by git. Values are typed in hidden with
  `scripts/secret.sh set NAME` and are never passed on a command line.
- **On the deployed site:** encrypted Worker secrets, sent with `scripts/secret.sh push`. They can be replaced but
  not read back.
- **Never in:** source files, manifests, tests, recorded fixtures, logs, error messages, commit messages, issues,
  or anything the site sends to a browser.

## How the server uses them

- Only the server calls a feed that needs a login. The browser never does, and never receives a key or a URL that
  holds one.
- A response from a keyed feed is turned into Shortstop's own shape before it is sent on. Nothing is passed
  through raw, and upstream errors are reported as "source not answering", never echoed.
- The server fetches only from the hosts its adapters name. Anything from a request that goes into an upstream
  URL is checked against a strict format first.
- A key is scoped to one feed and one job, and is rotated if it is ever exposed.

## What is checked

- `node scripts/sources.mjs validate` fails if any manifest has a credential written into a URL.
- A pre-commit hook scans staged changes for secrets and refuses a commit that contains one, or that stages a
  file from the private list in `.gitignore`.
- GitHub secret scanning and push protection are on for the repository.

## Running your own

Shortstop works with no keys at all on the free, open sources. To add a feed that needs an account, create the
account yourself, then `scripts/secret.sh set NAME` with the variable its manifest names.

## Reporting a problem

Use GitHub's private vulnerability reporting on this repository ("Security" tab, "Report a vulnerability").
Please don't open a public issue for a security problem.
