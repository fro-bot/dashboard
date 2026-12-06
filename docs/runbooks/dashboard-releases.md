# Dashboard releases

Releasable changes on `main` collect in one `release/pending` pull request. The App opens it and keeps it current on every push to `main`. The title shows the next release version, and the body lists the changes ready to ship. An ordinary merge to `main` does not publish an image.

## Release

Squash and merge the `release/pending` pull request whenever you want to ship. There is no hold, schedule, approval step or waiting period. Merging is the decision to release.

The Release workflow publishes the squash commit from that pull request. Its guard only checks that the commit is a notes-only squash of the App's `release/pending` pull request; it does not check who merged it. Release then builds, smoke-tests and scans the image, publishes it and requests deployment of the published version and digest. Production still requires approval in infra.

To refresh the pull request by hand, run `gh workflow run release-pending.yaml --ref main`.

## Recover a failed release

If Release fails, fix the cause on `main`. The next push refreshes `release/pending` right away. Its notes start from the last published release, so they still include the changes from the failed batch. Merge it to release. Nothing waits on the failed run.

If the failure was transient and nothing needs to change, re-run the failed Release run instead. Release cleans up its tag and GitHub Release when it fails, so a re-run starts clean.

If the image is published but the deployment request fails, request deployment in infra. Use the version and digest from the GitHub Release. Do not republish the image.
