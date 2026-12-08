import "./question-icon.css";

/** A transcript question row's icon: `ph-question-mark` stacked inside
 *  `ph-chat-circle`. The host's CSS sets the size (see question-icon.css). */
export function questionIconHtml(): string {
  return `<span class="q-icon" data-q-icon><i class="ph ph-chat-circle"></i><i class="ph-bold ph-question-mark q-icon__mark"></i></span>`;
}
