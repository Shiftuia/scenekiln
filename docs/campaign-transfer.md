# Campaign transfer

Settings → Campaign transfer exports the selected campaign as a `.scenekiln.json.gz` archive. By default it includes campaign and roster data, sessions, chunk metadata, image prompts, facts/history, recaps and stored text transcripts. It omits images and audio. On import, missing images have no image key; Journey and chunk views use their no-image placeholders. Recap narration text is retained, but audio is not restored.

The “Include images in export (experimental, large campaigns may fail to import)” switch is off for new and existing installations. Turning it on restores the prior export behavior (non-audio files, including images). Large image-inclusive archives can be exported but fail to import due to the decompressed archive limit (SR-02); use the default for portable backups. Older archives without an `includesImages` manifest field still import with their media. The manifest on new exports records the chosen mode.

The switch is a server-wide setting, not a per-campaign option. Hosted global settings are currently unavailable through `/api/settings` pending an operator/per-account design; self-host owners can change it in Settings. Exports exclude accounts, memberships, API keys, billing and raw audio in both modes. Keep your original images and audio separately if you need a complete media backup.
