/**
 * Shrinks a camera photo before it is queued: phones take 4–12 MB pictures, and a 1600 px JPEG is
 * plenty to show a tire label or a scuffed rim while uploading in seconds on one bar of signal.
 * Falls back to the original file if the browser cannot decode it (HEIC on some Android browsers).
 */
export async function preparePhoto(file: File, maxSide = 1600, quality = 0.82): Promise<{ blob: Blob; contentType: 'image/jpeg' | 'image/png' | 'image/webp' | 'image/heic' }> {
  try {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    canvas.getContext('2d')!.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', quality));
    if (blob) return { blob, contentType: 'image/jpeg' };
  } catch {
    // Not decodable here: send the original.
  }
  const type = (['image/jpeg', 'image/png', 'image/webp', 'image/heic'] as const).find((t) => t === file.type) ?? 'image/jpeg';
  return { blob: file, contentType: type };
}
