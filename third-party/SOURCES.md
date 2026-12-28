# Licence texts kept for packages that ship none

`scripts/notices.ts` writes the licence texts of all third-party packages into `dist/THIRD-PARTY-NOTICES.txt`. It
takes them from the packages. The packages below ship no licence file; their texts were taken from where their
authors publish them, unchanged, on 2026-12-28. A directory here is named like its package, and every file in it goes
into the notices of that package. The build fails when a directory names a package that is not part of the build any
more, and when a new package has no licence text.

| Package | File | Taken from |
| --- | --- | --- |
| `@kusto/language-service-next` | `LICENSE.txt` | `LICENSE` of <https://github.com/microsoft/Kusto-Query-Language> (commit `16fed11`), Apache License 2.0 |
| `@kusto/language-service-next` | `Bridge.NET-LICENSE.txt` | `LICENSE.md` in the NuGet package `Bridge.Core` 17.10.1 of Object.NET, Inc., Apache License 2.0 |
| `@redis/client`, `@redis/entraid` | `LICENSE.txt` | `LICENSE` of <https://github.com/redis/node-redis> (commit `79e270c`), MIT |
| `@nodable/entities` | `LICENSE.txt` | `LICENSE` of <https://github.com/nodable/val-parsers> (commit `b89ecb0`), MIT |
| `@fluentui/react-icons` | `LICENSE.txt` | `LICENSE` of <https://github.com/microsoft/fluentui-system-icons> (commit `acc9fda`), MIT |

Two things a reader should know:

- `@kusto/language-service-next` 12.4.1 says `"license": "MIT"` in its `package.json`, while the repository it is
  built from is under the Apache License 2.0. The notices carry the declared licence and the Apache text.
- The package contains `bridge.min.js` (Bridge.NET 17.10.1). Its header points to
  `https://github.com/bridgedotnet/Bridge/blob/master/LICENSE.md`; that repository is not public any more. The text
  here is the `LICENSE.md` that the NuGet packages of the same version (`Bridge`, `Bridge.Core`, `Bridge.Min`) carry.

`pg-types`, `pgpass`, `priorityqueuejs` and `semaphore` ship no licence file either; the notices carry the licence
section of their README. For `priorityqueuejs` and `semaphore` that section says only "MIT": their authors publish
no further text, in the package or in the repository.
