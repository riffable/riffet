# Contributing

## Setup

Requires Node.js >= 24.19 and pnpm.

```bash
pnpm install
pnpm dev        # server
pnpm dev:web    # web client with hot reload, in a second terminal
```

Native clients live in `apps/macos` (Xcode, XcodeGen) and `apps/mobile` (Gradle for Android, Xcode for iOS); see [docs/MACOS.md](docs/MACOS.md) and [docs/MOBILE.md](docs/MOBILE.md).

## Checks

Before editing, read the repository rules and checks for the files you plan to change. After editing, verify those paths. For example:

```bash
pnpm aif context apps/web/src/app/session/Composer.tsx
# Make your changes.
pnpm verify apps/web/src/app/session/Composer.tsx
```

If a generated file is stale, run its matching `pnpm gen:*` script and repeat verification. CI runs the full set of checks in the [verify workflow](.github/workflows/verify.yml).

## Conventions

Code and documentation conventions are in [AGENTS.md](AGENTS.md). Keep changes focused, reuse existing dependencies and components, and add tests only for core behavior.

## Releases

Maintainers prepare a version with `pnpm release:prepare <version>` and push the release commit and its tag. The [release workflow](.github/workflows/release.yml) builds the assets, smoke-tests the npm package, and publishes the release. Changing a published asset requires a new version. See the [release guide](docs/RELEASE.md) for stable and beta releases.

## License

Riffet is licensed under Apache-2.0. By submitting a contribution you agree that it is licensed under the same terms.
