# Self-contained starter packs

Select these starters directly in the Activity under **Moderation packs**, or build standalone `.typecheck.json` files (plus `starters/SHA256SUMS`) and import them through **Moderation packs → Pack file**. Preview first. Rules begin disabled, automatic enforcement off, with no destination approval.

- `reviewed-scam-references`: 33 owner-reviewed scam images and a reference group; no rules.
- `image-scam-analysis`: editable image-analysis definition and disabled review rule.
- `combined-scam-setup`: the same references, standalone definition, and separate reference/content review rules.
- `custom-template`: editable observable-policy definition and disabled review rule.

These are supplied templates and, for reference images only, human-reviewed examples. Software compatibility tests are separate evidence. No measured model accuracy or live deployment validation is claimed. The reference collection is not labeled exclusively crypto-specific. MIT code licensing does not establish redistribution rights for supplied images; retain [source provenance](../data/scams/README.md) and establish rights before redistribution.

## Building starter pack artifacts

Generated `starters/*.typecheck.json` files and `starters/SHA256SUMS` are not committed to Git because the reference packs embed base64 copies of `data/scams/images/` (~33 MiB) and `server/pack-starters.ts` constructs them dynamically at runtime. CI builds, validates, checksum-verifies, and uploads them as the `starter-packs` workflow artifact on every run.

To generate and verify them locally after installing dependencies:

```bash
npm run build
node scripts/build-starter-packs.mjs
(cd starters && sha256sum -c SHA256SUMS)
```

Image bytes are embedded unchanged from `data/scams/images`; their manifest checksums are validated during generation. The Activity builds packs using its installed normalization version, while generated files record the build used to produce them; other codec builds may show an explicit compatibility warning. See [format, conflicts, mapping and complete-policy boundaries](../docs/MODERATION_PACKS.md).
