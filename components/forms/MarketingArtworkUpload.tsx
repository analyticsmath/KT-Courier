"use client";

import { currentStoreScopedHref } from "@/lib/client-platform/store-context-links";
import { useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/Button";
import { Label } from "@/components/ui/Label";
import { FileInput } from "@/components/ui/FileInput";
export function MarketingArtworkUpload() {
  const router = useRouter();
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [notice, setNotice] = useState("");
  async function upload(form: HTMLFormElement) {
    setBusy(true);
    setError("");
    setNotice("");
    const f = new FormData(form),
      file = f.get("file");
    if (!(file instanceof File) || !file.size || file.size > 4 * 1024 * 1024) {
      setError("Select a JPG, PNG, WebP or MP4 file up to 4 MB.");
      setBusy(false);
      return;
    }
    try {
      const r = await fetch(currentStoreScopedHref("/api/store/marketing-media"), {
        method: "POST",
        body: f,
      });
      const b = await r.json();
      if (!r.ok) throw Error(b.error ?? "Artwork upload failed.");
      form.reset();
      setNotice(
        "Artwork uploaded. Select it when attaching campaign creative.",
      );
      router.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Artwork upload failed.");
    } finally {
      setBusy(false);
    }
  }
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void upload(e.currentTarget);
      }}
      className="space-y-4"
    >
      <Label htmlFor="marketing-artwork">Upload campaign artwork</Label>
      <FileInput
        id="marketing-artwork"
        name="file"
        accept="image/jpeg,image/png,image/webp,video/mp4"
        required
        disabled={busy}
        className="block w-full text-sm"
      />
      <p className="text-sm">
        JPG, PNG, WebP or MP4 up to 4 MB. MP4 must use H.264, be at most 60 seconds and no larger than 1920 pixels on either side. Uploaded artwork is private until reviewed and approved for a campaign.
      </p>
      <Button type="submit" loading={busy}>
        Upload artwork
      </Button>
      {error && <p role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
    </form>
  );
}
