# Contributing

Issues and pull requests are welcome in English or Chinese.

- Sign off every commit with `git commit -s`.
- Run `node --test` before opening a pull request. See [Tests](README.md#tests) for the integration tests that need the LUNA Builder SDK.
- `README.md` and `README.zh-CN.md` mirror each other, so change both.
- This repository is public. Remove email addresses, user names, machine names and local paths from commits, logs and reports.

## Labels

The labels are listed in [.github/labels.json](.github/labels.json). The [organization label standard](https://github.com/synchain-oss/ci-workflows/blob/main/labels/README.md) explains when to use each one. Do not create labels outside that list.

- Outside contributors do not need to set labels. A maintainer does that during triage.
- Maintainers and AI agents who open an issue directly set exactly one `type/` and one `prio/` label, and do not add `status/needs-triage`. That label is reserved for issue forms.
- Issues for review findings deferred to later also get `source/review`.
- Pull requests also get exactly one `type/` and one `prio/` label, copied from the linked issue if there is one.
