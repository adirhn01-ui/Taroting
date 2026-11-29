# Taroting 0.9.6

Lift part of a PDF page out and move it, draw with one Brush that has three
presets, close the gaps in a timeline with one key, and style part of a text
in video projects. Also: choose exactly which pages to export or insert,
spelling underlines while you type, and one colour button in every editor.

## Highlights

### Cut out part of a PDF page

Pick Cut out (C) in the PDF editor's tool row and drag a box around part of
a page. That part becomes a sharp piece that stays selected, so you can drag
it somewhere else right away: a corner handle keeps its proportions, a side
handle squishes it. The spot it leaves behind is filled with the page's own
colour; with the piece selected, the right panel's Cut-out section has
**Fill behind**, where you can pick any colour, or None to show the original
page there again, which makes the piece a copy. Your own marks over that area
stay where they are. Copy, paste and duplicate work on pieces, also into
another PDF project, and the cut is one undo step.

**Before you use it on private documents:** an exported PDF still contains
the whole original page under each piece and its fill, hidden. Someone with
the right tools can get it back, for example by copying the text. Cut out is
not a way to remove confidential content. To share only what you see,
export the pages as images (Export → Image). The Cut out panel says this
too.

### One Brush with Pen, Pencil and Marker

In the image editor and the PDF editor, the separate Pen, Pencil and Marker
buttons are now one **Brush** button with those three presets. P, B and H
still pick Pen, Pencil and Marker, and each preset keeps its own size,
opacity, colour and pressure. Under More you'll find **Pressure** (for a pen
tablet) and **Smoothing** (Off, Low, Medium or High); Medium is the
smoothing 0.9.5 used. In the image editor the options open in a pop-up above
the tool row (click Brush a second time); in the PDF editor they are in the
right panel.

### Close gaps in the video editor

Press G, or right-click a clip, a layer or empty timeline space and choose
**Close gaps**. With no clip selected, every stretch where all layers are
empty is removed, including empty time before the first clip, and markers
move with the clips. With a clip selected, only that clip is pulled back
until it meets the clip before it on its layer, or the start of the
timeline. Each use is one undo step.

### Style part of a video text

Text in video projects can now have more than one style, as it already could
in image projects. Select some words in the Text field of the properties
panel, then change the font, size, colour, bold or italic: only those words
change. A note reads "Changes apply to the selected text", and **Whole
text** goes back to styling all of it. Ctrl+B and Ctrl+I work on the
selection, and the exported video looks the way the preview does.

### Choose your pages

In the PDF editor's export dialog, **Pages** is now **All pages** or
**Custom** on the PDF tab, and **This page**, **All pages** or **Custom** on
the Image tab. Custom has one **Page numbers** field that takes pages and
ranges such as 1, 3, 5-8, tells you while you type when something is wrong,
and always exports in the document's own order. When you insert pages from a
PDF, a chooser now shows every page as a thumbnail: click to choose,
Shift+click for every page in between, and **Insert** says how many pages go
in.

## Also new

### PDF editor

- **Opacity on more marks.** Text boxes, shapes, pictures and signatures now
  have Opacity in the right panel, from 1 % to 100 %, as pen lines and
  highlights already did. A text box fades its text, fill and border
  together, and the exported PDF uses real transparency.
- **Opacity for new text and shapes.** The Text and Shapes tools have their
  own Opacity, remembered for next time.
- **Filled, dashed and rounded shapes.** Rectangles and ellipses can have a
  Fill (None or a colour). Under More, any shape can have a **Dashed line**
  and rectangles **Rounded corners**. The exported PDF matches.
- **Part eraser.** The Eraser's **Erase** choice has **Whole** (the default,
  as before) and **Part**, which rubs out only the part of a pen, pencil or
  marker line it passes over.
- **Brush circle on the pointer.** With the Brush or the Eraser, the pointer
  shows a circle as wide as the line will be.
- **Several pages at once.** With several pages selected in the pages panel,
  right-click → Extract pages fills those pages in under Custom, and the
  menu offers **Export pages as images** for the same pages.
- **Spelling in text boxes.** PDF text boxes underline misspelled words;
  right-click a word for suggestions. Fill forms fields follow the same
  Check spelling switch.

### Image editor

- **Spelling in image text.** Misspelled words are underlined while you
  type, and a right-click on a word offers suggestions.
- **Filled, dashed and rounded shapes.** With Shapes picked, the tool row
  has None and Fill color for rectangles and ellipses; the pop-up adds
  Opacity, Dashed line and, for rectangles, Rounded corners. Fill and
  outline fade together, with no darker band where they meet.
- **The brush circle matches the line** at any zoom, and while it shows it
  takes the place of the crosshair.

### Video editor

- **Hide the media bin and the properties panel**, with the handle on each
  panel's edge or with F4 and Shift+F4. Both keys can be changed in
  Settings → Shortcuts.
- **The colour button.** Text and Solid clips, and the Add text and Add solid
  dialogs, now use Taroting's own colour button and picker, with the
  eyedropper. A Solid changes colour as you move through colours; a Text
  changes when you finish a pick.
- **Recent colours everywhere.** Colours you pick in the video editor join
  the same recent colours as the image and PDF editors.
- **Spelling.** The Text field and the Add text dialog follow the new Check
  spelling switch.

### Every editor and Settings

- **Check spelling.** Settings has a new **Typing** card with a **Check
  spelling** switch, on by default. Names, searches, number fields and the
  colour code field are never checked, and the underlines never reach an
  export.
- **One colour button.** The colour rows in the panels and dialogs of all
  three editors are now the same button: the colour, its code (such as
  #ffd400) or None, and the picker with the eyedropper behind it.
- **Panel handles.** Each side panel has a slim handle at mid-height on its
  inner edge. Click it to hide or show the panel; while the panel is hidden
  the handle stays at the window edge.

## What's different from 0.9.5

- **Brush, Eraser and Shapes sizes are in picture pixels (images) and
  points (PDFs).** A line of a given size is now the same thickness on the
  page at every zoom; in 0.9.5 the size was measured on the screen, so a
  line drawn zoomed out came out thicker. Sizes go from 0.5 to 1000, and the
  size is the widest line the stroke paints.
- **PDF sizes you saved keep their number,** which now means points. At
  100 % zoom a pen line therefore looks about a third thicker than in 0.9.5.
- **Image editor on a high-DPI screen:** with display scaling above 100 %, a
  line of a given size at 100 % zoom is thinner than in 0.9.5, which
  multiplied the size by the screen's scaling.
- **Bigger first sizes on big photos.** When an image project opens, the
  starting sizes grow with the picture (up to 16 times), so the first line
  on a large photo looks about as wide as in 0.9.5. The Pencil starts at 3
  instead of 2.
- **[ and ] step through fixed sizes:** 0.5, 1, 1.5, 2, 3, 4, 6, 8, 12, 16,
  24, 32, 48, 64, 96, 128, 192, 256, 384, 512, 768, 1000.
- **Highlight is now Highlight text**, in the tool row and in Settings →
  Shortcuts. Its key is still L. Freehand marking is done with the Brush's
  Marker.
- **Image eraser choices are renamed** from Stroke and Pixel to Whole and
  Part. The image tool row now reads Select, Brush, Eraser, Shapes and Text,
  with the Ruler beside them, and the shape colour is called Line color.
- **The export dialog's From and To boxes are gone.** "Range" and "Page
  range" are replaced by Custom with a typed list. A list like "1, 500"
  exports only those two pages, not everything between them.
- **The panel buttons left the bottom row** of the image and PDF editors.
  The handles on the panel edges replace them, with the same keys (F4 and
  Shift+F4).
- **"More colors" is gone** from the PDF editor; the colour button replaces
  it. The picker now opens with its hex code field selected, so you can type
  or paste a code at once (in 0.9.5 it started on the colour square).
- **Opacity stops at 1 %.** In 0.9.5 a selected mark's Opacity went down to
  0 %, which made it invisible.
- **A selected pen line or shape** shows Size, Opacity, Color and Fill in the
  same order as the tool that drew it. "Width" is now "Size", in points, and
  a single pen line is titled Pen, Pencil or Marker instead of "Ink".
- **Spelling is now checked in PDF text boxes and image text,** where 0.9.5
  had it off. Turn it off with Settings → Typing → Check spelling.
- **Settings → Shortcuts** gains Close gaps, Cut out (PDF) and the two video
  panel keys, and lists the Brush presets as Brush: Pen, Brush: Pencil and
  Brush: Marker.

## Opening projects across versions

- **0.9.5 projects open in 0.9.6 as they were.** The project format numbers
  are unchanged; everything new is stored as extra, optional information.
- **A 0.9.6 PDF or image project opened in 0.9.5** opens without an error,
  but shapes show as plain, fully opaque outlines with no fill, dashes or
  rounded corners. In a PDF project, text boxes, pictures and signatures you
  faded also show fully opaque, and cut-outs and their fills are gone, so
  the page shows its original content there. Saving it in 0.9.5 can lose
  those additions.
- **A 0.9.6 video project with styled text parts** opens in 0.9.5 with the
  text in its base style only.
- **A PDF that lost pages.** If a project's PDF was replaced by a shorter
  one, cut-outs taken from pages it no longer has are removed with their
  fills when the project opens, and a message says how many.

## Fixes

- **Faded pictures made exported videos too long.** A picture on an upper
  layer with opacity keyframes (a keyframed fade, for example) made the
  export far longer than the timeline: at 60 fps, a 1-second timeline came
  out 2.4 seconds long. Taroting read the picture at 25 frames a second
  while its fade was made at the export's frame rate. Such pictures are now
  read at the export's frame rate and the video has the timeline's length.
  Every other export is unchanged. This mistake was in 0.9.5 and earlier
  versions.
- **A None fill or border could turn white or black.** On a PDF text box, or
  the Text tool, whose Fill or Border was None, opening the colour picker
  and closing it without choosing a colour set the fill to white or the
  border to black, and so did trying colours and then pressing Escape. It
  now stays None. This mistake had been there since 0.9.3.
- **Closing the window during a colour preview saved the preview.** In the
  PDF editor, a colour you were only trying in the picker was saved into the
  project when the window closed. Now it is dropped, and the last colour you
  actually chose is kept. This mistake was in 0.9.5.
- **Keyboard focus was lost after the colour picker.** In the PDF editor, a
  picker opened from the keyboard left the focus nowhere when it closed, so
  the next Tab started at the top of the window. Focus now goes back to the
  colour button you opened it from. This mistake was in 0.9.5.

**Known limits:**

- Cut out hides what it covers but does not remove it: the exported PDF
  keeps the whole original page underneath (see "Cut out part of a PDF page"
  above).
- Highlights, comments or stamps that a PDF already had from another app,
  inside an area you cut out or under a piece you moved, are hidden on
  screen but still appear on top in every exported PDF.
- Cut out works only on pages that come from a PDF, not on blank or picture
  pages, and cut-outs have no Opacity.
- In PDFs, the Part eraser works on pen, pencil and marker lines only; other
  marks stay as they are.
- The Highlight text tool has no Opacity of its own; select a highlight
  afterwards to change it.
- The image editor's Brush, Eraser and Shapes settings start from their
  defaults each time an image project opens.
- Pressure only does something with a pen tablet or stylus; a mouse always
  draws at full pressure.
- Styling part of a text is not available for right-to-left text (Hebrew,
  Arabic) yet, in video or image projects. In the image editor, a font
  picked from the tool row while part of such a text is selected changes the
  whole text.
- When the selected part of a text has several colours, picking a colour
  and then pressing Escape puts one colour on the whole part; Undo brings the
  mix back. Picking the whole text's current colour does not clear colours
  set on parts.
- Enter in the colour picker's code field applies the colour but keeps the
  picker open, and Escape afterwards goes back to the colour it opened with.
  Click Done or outside the picker to keep it.
- A styled video text larger than 16,384 pixels on a side or 32 million
  pixels in area can't be exported. A project with a great many styled text
  clips can reach the existing limit on clips in one export.
- The video editor selects one clip at a time, so Close gaps with a clip
  selected moves only that clip. Clear the selection to close every gap.
