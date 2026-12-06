# Dashboard releases

Releasable changes on `main` collect in one `release/pending` pull request. The title shows the next release version, and the body lists the changes ready to ship. An ordinary merge does not publish an image.

## Release a batch

Submit an **Approve** review after the pending pull request's required checks pass. Let the App merge the pull request; do not merge it yourself. The approval applies to that commit only. If the branch changes, review and approve it again.

If you approved while checks were still running, run Release Pending on `main` in `review` mode after they pass. This mode only rechecks the current approval.

To stop scheduled releases, add the `release-hold` label. The hold carries to the next pull request. To resume scheduled releases, remove the label. A current approval can release a held batch early.

The scheduled gate runs Sunday and Wednesday at 15:00 UTC. It skips a held batch or one that cannot merge. Read the Release Pending run summary for the reason.

The Release workflow publishes the exact squash commit from the pending pull request. It requests deployment of the published version and image digest. Production still requires approval in infra.

## Recover a failed release

The Release workflow cannot be started manually. If publication stops, open the Release run for the squash commit. Compare its commit, Git tag, GitHub Release, and image digest before you retry. A tag alone does not prove that publication finished. Do not rerun a completed release.

If the guard reports no associated pull request, make sure that GitHub now links the squash to the merged PR. If the publisher was skipped and no release exists for that squash, rerun the workflow for that commit.

If Release failed before it published anything, rerunning it rebuilds the old commit. That doesn't help when the fix landed on `main` after the batch merged. In that case Release Pending replaces the failed batch with a new `release/pending` pull request from current `main`. Its notes start from the last published release, so they include the changes from the failed batch. Release Pending replaces a batch only when all of these are true:

- Release can never publish the failed squash commit. Either no Release run exists for it (the owner deleted the run, and the batch merged more than a day ago), or its one Release run is more than 31 days old, so GitHub no longer allows a re-run. This doesn't depend on the run's own `release.yaml`, so it also covers runs of older versions of the workflow.
- If the run still exists, it is complete and failed. In every attempt, the Release job failed and skipped the publication steps: creating the tag, promoting the release image tags, creating the GitHub Release, and promoting `latest`.
- No Git tag points at the squash commit, and no GitHub Release targets it or names it as `Source`.
- The `latest` image still has the digest from the last published release.

While the failed run can still be re-run, Release Pending reports `Previous batch failed before publication, but Release run <id> can still be re-run until <time>` and makes no changes. To recover sooner, open the run and confirm that the Release job skipped all four publication steps in every attempt, and that no tag, GitHub Release or `latest` image came from it. Then delete the run (`gh run delete <id>`) and run Release Pending on `main` in `prepare` mode. Deleting the run removes its logs, so save anything you need first. Never re-run the failed run instead.

If any other check fails, Release Pending keeps reporting `Previous batch publication has not settled` and makes no changes. Compare the run, tag, GitHub Release and image yourself before you go further. If no release-eligible change landed on `main` since the failed batch, the notes match the ones already on `main` and Release Pending reports `No new release-eligible changes`. Land the fix first. The new pull request always needs an owner action, even if adding `release-hold` failed: approve its current commit, or remove the hold yourself. The Trivy gate, the review gate and the digest checks apply to it as they do to any batch.

If the image is published but the deployment request fails, request deployment in infra. Use the version and digest from the GitHub Release. Do not republish the image.

If Release Pending reports `Unknown merged predecessor merger`, check the merge history of `release/pending` against the last published release. Identify who merged each newer pull request before retrying. Do not merge another batch while the merger is unknown.

## First batch

Before the workflow change merges, make sure that all existing Release runs are complete and that the `release-hold` label exists. Leave the Release workflow enabled.

1. Make sure that the App opens one held `release/pending` pull request and that all required checks appear.
2. If the batch is ready to ship, approve its current commit while the hold remains on.
3. Make sure that the App squash starts Release for that exact commit and that the deployment request matches its digest.
4. If the release succeeds, remove the hold on a pending batch when scheduled releases can resume.
