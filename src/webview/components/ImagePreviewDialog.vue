<script setup lang="ts">
  import { tv } from 'tailwind-variants';
  import { ref, watch } from 'vue';
  import { BTN, HEADING } from '../hierarchy';
  import { closeImagePreview, previewImage } from '../image-preview';
  import { IMAGE_PREVIEW_CLOSE_TITLE } from '../useBoard';

  /**
   * THE PICTURE, FULL SIZE, OVER EVERYTHING ELSE.
   *
   * USER, 2026-09-22: _"attached images could live closer to input, with preview on click"_. The
   * copies painted on the cards are capped at `max-h-64` on purpose — see `image-preview.ts` — so
   * this is where a screenshot is actually READ. It paints whatever `openImagePreview` was handed
   * and fetches nothing: the bytes are the ones already on screen.
   *
   * A NATIVE `<dialog>` opened with `showModal()`, the same choice `ActivityDialog` made and for
   * the same reason: the focus trap, `Esc`, the inert background and the backdrop are the
   * platform's rather than four more things to get wrong. `@close` fires for every way it can be
   * dismissed, so the module's state follows the element instead of the other way round.
   *
   * MOUNTED ONCE, BY `App.vue`. A dialog per task card would be one `<dialog>` per row in the DOM
   * for a gesture only ever aimed at one image at a time.
   */
  const el = ref<HTMLDialogElement | null>(null);

  watch(previewImage, image => {
    const dialog = el.value;
    if (!dialog) return;
    if (image && !dialog.open) dialog.showModal();
    else if (!image && dialog.open) dialog.close();
  });

  /**
   * A CLICK ON THE DIM AREA PUTS IT AWAY. The backdrop is not an element, so a click on it lands on
   * the `<dialog>` ITSELF — which is exactly what this checks. A click on the picture or the header
   * has one of them as its target and is left alone, so the gesture cannot go off under the pointer
   * while somebody is reading.
   */
  const onBackdrop = (e: MouseEvent): void => {
    if (e.target === el.value) closeImagePreview();
  };

  const uiFn = tv({
    slots: {
      /** `m-auto`: a modal `<dialog>` centres itself through `margin: auto`, which Tailwind's
       *  preflight resets to 0 — without it the image opens pinned to the top-left corner (measured
       *  in Chromium for `ActivityDialog`, same fix). `max-w/max-h` rather than fixed sizes: the
       *  frame is the picture's, so a narrow screenshot does not get a wide empty box around it. */
      dialog:
        'm-auto max-w-[94vw] max-h-[92vh] p-0 rounded-xl border border-zinc-700 bg-zinc-900 text-zinc-100 backdrop:bg-black/70',
      frame: 'flex flex-col max-h-[92vh]',
      head: 'flex items-baseline gap-2 flex-wrap border-b border-zinc-800 px-4 py-2',
      title: `${HEADING.lead} min-w-0 break-all`,
      hint: 'text-[11px] text-zinc-400 flex-1',
      close: `${BTN.secondary} shrink-0`,
      /** The one thing this dialog exists for: as big as the window allows, never cropped and never
       *  blown up past its own pixels — an upscaled screenshot is less readable than the small copy
       *  the reader clicked to get away from. */
      body: 'min-h-0 overflow-auto p-3',
      image: 'block mx-auto max-w-full max-h-[80vh] object-contain rounded',
    },
  });

  const ui = uiFn();
</script>

<template>
  <dialog
    ref="el"
    :class="ui.dialog()"
    aria-label="Attached image at full size"
    @click="onBackdrop"
    @close="closeImagePreview()"
  >
    <!-- Built only while one is up: a closed dialog stays in the document, and a `src` left on an
         `<img>` inside it keeps a whole decoded screenshot in memory for a board nobody is looking
         at through it. -->
    <div
      v-if="previewImage"
      :class="ui.frame()"
    >
      <div :class="ui.head()">
        <h2 :class="ui.title()">{{ previewImage.name }}</h2>
        <span
          :class="ui.hint()"
          title="The same image the card is showing, at its own size. Nothing was fetched to open it."
        >
          full size · Esc closes
        </span>
        <button
          type="button"
          :class="ui.close()"
          :title="IMAGE_PREVIEW_CLOSE_TITLE"
          @click="closeImagePreview()"
        >
          Close
        </button>
      </div>

      <div :class="ui.body()">
        <img
          :class="ui.image()"
          :src="previewImage.src"
          :alt="previewImage.alt"
        />
      </div>
    </div>
  </dialog>
</template>
