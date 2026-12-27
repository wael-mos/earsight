const MIN_TEXT_PX = 16;

/** The text height in pixels. `area` is where the captions are placed: the video, or the screen or window around it. */
export function captionSize(
  area: { width: number; height: number },
  video: { videoWidth: number; videoHeight: number } | undefined,
  percent: number,
): number {
  // Nine sixteenths of the width of an upright video would be too small to read.
  const isUpright = video !== undefined && video.videoHeight > video.videoWidth && area.height > area.width;
  const height = isUpright ? area.width : Math.min(area.height, (area.width * 9) / 16);
  return Math.max(MIN_TEXT_PX, (height * percent) / 100);
}
