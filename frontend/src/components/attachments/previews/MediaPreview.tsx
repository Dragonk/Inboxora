import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { PreviewFile } from '../../../utils/attachments/types.ts';
import { useBlobUrl } from '../usePreviewResource.ts';
// Direct URL playback would let <video preload="metadata"> request a Range
// instead of the whole file, but the attachment route cannot serve a media
// element: a preview response requires the X-Requested-With: MailFlow header
// (media elements send no custom headers), and every Range request re-spools
// and re-scans the complete attachment before the first byte because there is
// no verified-file cache. The already verified blob from the preview surface is
// therefore the only safe source until the backend exposes a tokenised,
// range-capable media URL.
export default function MediaPreview({ file, kind }: { file: PreviewFile; kind: string }) {
  const { t } = useTranslation(); const url = useBlobUrl(file.blob); const [failed, setFailed] = useState(false);
  return <section className="attachment-media">{failed ? <p role="alert">{t('attachment.preview.codecUnavailable')}</p>
    : kind === 'video' ? <video src={url} controls preload="metadata" playsInline aria-label={file.filename} onError={() => setFailed(true)} />
      : <audio src={url} controls preload="metadata" aria-label={file.filename} onError={() => setFailed(true)} />}</section>;
}
