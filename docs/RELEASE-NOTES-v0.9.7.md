# Taroting 0.9.7

Cut out now comes in four shapes and works on photos too, every piece you
cut is kept on a shelf so you can place it again, the viewer's right-click
menu can copy or delete the file you are looking at, and a video you opened
on its own can be exported over the original.

## Highlights

### Cut out in four shapes

Cut out (C) in the PDF editor now has a **Shape** choice in the right
panel: **Rectangle**, **Ellipse**, **Lasso** (draw freehand around
something) and **Polygon** (click corner by corner). Hold Shift for a
square or a circle. A polygon is finished with Enter, a double-click or a
click on its first corner; Backspace takes back one corner and Escape drops
it. Every shape behaves like the rectangle did: the piece stays selected,
moves, resizes and squishes, and **Fill behind** fills the spot it left in
the outline's own shape. The exported PDF shows each piece only inside its
outline.

**Before you use it on private documents:** as in 0.9.6, an exported PDF
still contains the whole original page under each piece and its fill,
hidden. Cut out is not a way to remove confidential content. To share only
what you see, export the pages as images (Export → Image).

### Cut out in the image editor

The image editor has the same tool with the same four shapes: the last
button in the tool row, key C. Click the button a second time for its
options. A cut erases nothing. The piece becomes a layer of its own, and
the photo it came from shows the spot as **Transparent** (the default), a
colour, or **None**, which leaves the photo whole and makes the piece a
copy. Pieces move, resize and squish; a squished piece shows **Width (%)**
and **Height (%)** in place of one Scale. Deleting a piece brings the photo
back whole, and a cut is one undo step.

### Elements: place a piece again

Every piece you cut is kept under **Elements** at the foot of the right
panel while Cut out is the tool, in both the PDF and the image editor.
Click a tile to place the piece in the middle of the view, or drag it to
where you want it. The x on a tile removes it and **Clear all** empties the
shelf; Undo brings them back. A project keeps up to 100 elements, stored in
the project file.

### Right-click a file in the viewer

A right-click on a picture, and the ... button, now offer **Copy** (the
picture itself, ready to paste), **Copy file path**, **Set as desktop
background** and **Delete**, beside Open as project and Show in folder.
Videos and PDFs get Copy file path and Delete. Delete asks first, moves the
file to the Recycle Bin and shows the next file in the folder. A file is
never deleted for good: on a drive without a Recycle Bin the delete is
refused. Set as desktop background is offered for JPEG, PNG, BMP and GIF
pictures.

### Replace the original

When you open one video on its own, cut it and export, the export dialog
has a new **Save** row: **Save as a new video** (as before) or **Replace
the original**. Replace keeps the video's name, folder and file type. The
new video is written completely first; only then does the original go to
the Recycle Bin and the new video take its place. Cancel, or an export that
fails, leaves the original untouched. If Windows will not move the original
(for example because another program has it open), it stays where it is and
the new video is saved beside it as "name (new)". The choice appears for a
temporary project made from one MP4, MOV, WebM or AVI video; saved projects
and projects with more than one video export as before.

## What's different from 0.9.6

- **Cut out's panel has a Shape list** above its other settings, in the PDF
  editor. The shape you pick is remembered and shared with the image editor.
- **Escape during a rectangle drag cancels the cut.** In 0.9.6 the drag
  could only be finished.
- **The image tool row has one more button,** Cut out, after Text.
  Settings → Shortcuts lists it as "Cut out (image, PDF)".
- **The viewer's menu is longer.** Open as project and Show in folder are
  now the third and fourth rows on a picture.
- **The export dialog can show a Save row** at the top, only for a video
  opened on its own.

## Opening projects across versions

- **0.9.6 projects open in 0.9.7 as they were.** The project format numbers
  are unchanged; everything new is stored as extra, optional information.
  Pieces cut in 0.9.6 are not added to Elements.
- **A 0.9.7 PDF project opened in 0.9.6** shows every shaped piece and its
  fill as the rectangle around the outline. Saving it in 0.9.6 turns them
  into rectangles for good.
- **A 0.9.7 image project opened in 0.9.6** shows each cut photo whole and
  each piece as a rectangle. Opened in 0.9.7 again, the cuts are back.
- **Elements** are not shown by 0.9.6, and it keeps them when it saves.

## Fixes

- **A press on the PDF editor's scrollbar drew on the page.** With the
  Brush, Text, Shapes or Cut out in hand, a press on the bar under or
  beside the pages counted as a press on the page behind it, so dragging
  the bar drew a line or placed a box. The bar now keeps its presses, also
  while Space is held to pan. This mistake was in 0.9.6 and earlier.
- **Escape after a colour pick on part of a video text** put one colour on
  the whole part. It now puts back exactly the colours the part had.
- **Picking the colour the whole text already has** did not clear the
  colours set on its parts, in video and image text. It does now.
- **An image text colour written in capital letters** in the project file
  added an undo step each time the colour picker closed.
- **Two notices appeared where one was enough** when a PDF that had lost
  pages took a cut-out with it and left no page that could be removed.

**Known limits:**

- Cut out hides what it covers but does not remove it: the exported PDF
  keeps the whole original page underneath (see "Cut out in four shapes").
- Highlights, comments or stamps that a PDF already had from another app,
  inside an area you cut out or under a piece you moved, are hidden on
  screen but still appear on top in every exported PDF.
- In the PDF editor, Cut out works only on pages that come from a PDF, not
  on blank or picture pages, and cut-outs have no Opacity.
- An element made from a photo follows that photo's file: if the file
  changes or goes missing, its tiles can no longer be placed. A photo that
  is linked to a new file does not update its elements.
- An image element placed again shows the photo under spots that earlier
  cuts had left in that piece.
- While an image text is open for typing with part of it selected, the
  colour fixes above do not apply yet.
- When the settings above Elements are taller than the panel, the shelf
  rests on the panel's bottom edge, and Tab can land on a setting behind it.
  Scroll the panel to bring that setting into view.
- Delete in the viewer, pressed right after opening a large video, can
  answer "it is open in another program" once, because Taroting's own
  reading of the file had not finished. Press Delete again.
- Replace the original is still offered after you remove the video's clip
  from the timeline; the export would then put whatever the timeline holds
  under the video's name.
- After a replace, the editor behind the result still shows the old cuts
  until you press Show video.
- Copy in the viewer scales a picture down when it is larger than the
  engine can draw in one piece.
- Set as desktop background is not offered for WebP or AVIF pictures.
