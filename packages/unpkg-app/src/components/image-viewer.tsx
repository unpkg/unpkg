import { type VNode } from "preact";

export interface ImageViewerProps {
  alt?: string;
  src: string;
}

export function ImageViewer({ alt, src }: ImageViewerProps): VNode {
  return (
    <div class="py-8 border-b border-x border-hairline-strong dark:border-dark-border bg-paper dark:bg-dark-page">
      <img alt={alt} src={src} class="w-3/4 block mx-auto" />
    </div>
  );
}
