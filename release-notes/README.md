# Release notes

One file per version: `release-notes/X.Y.Z.md` (for example `4.0.2.md`). The release
workflow uses it for two things:

- the text in the app's update dialog (**Updates**), which installed copies show before they update;
- the top of the GitHub release page, followed by GitHub's "Full Changelog" link.

Without the file, both show GitHub's generated list of pull request titles, which is written for
developers, not users.

## Writing it

- Write for people who use the app, not for contributors: what changed for them and what they
  need to do, if anything. Leave out refactors, CI and dependency bumps unless users notice them.
- Keep it short: a sentence of context, then a few bullets. The update dialog is a small box.
- Users read the notes in the version they are updating from. From 4.0.2 on the update dialog
  shows them formatted (headings, `-` bullets, **bold**, `code` and links); 4.0.1 and earlier
  show the raw text, so markdown symbols (`###`, `**`) appear as typed. Stick to those
  elements, which read fine either way. Tables, images and HTML are not formatted.
- No version heading needed; the dialog and the release page already show the version.

## When

Add the file in the pull request (or a small one of its own) before cutting the release, or pass
it to the release script, which commits it with the version bump:

```bash
npm run release -- patch --notes path/to/notes.md
```

The notes are read from the tagged commit, so fix them before tagging. See DEVELOPMENT.md
"Releasing" for how to correct them afterwards.
