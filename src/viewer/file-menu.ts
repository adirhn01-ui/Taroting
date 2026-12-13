// Which rows the viewer's More menu offers for a file. Pure: no DOM, no IPC,
// so the rule is pinned by a unit test without mounting the viewer. The
// viewer turns each row into a MenuItem and wires what it does.

import { fileExt } from "../core/format";
import { elementFor } from "./stepper";

export type FileRow = "copy" | "copyPath" | "openAsProject" | "showInFolder" | "background" | "delete";

export const ROW_LABEL: Readonly<Record<FileRow, string>> = {
  copy: "Copy",
  copyPath: "Copy file path",
  openAsProject: "Open as project",
  showInFolder: "Show in folder",
  background: "Set as desktop background",
  delete: "Delete",
};

/** The picture types Windows takes as a desktop background. The backend
 *  refuses any other (src-tauri/src/file_actions.rs keeps the same ten, and a
 *  test reads that file to keep the two lists equal), so the row is offered
 *  only for these: a row that can only fail is worse than no row. */
export const BACKGROUND_EXTENSIONS: readonly string[] = ["jpg", "jpeg", "jpe", "jfif", "png", "bmp", "dib", "gif", "tif", "tiff"];

/** The rows for `path`, in menu order. A picture is what the viewer shows in
 *  its <img> (a GIF included); the extension is compared lower-cased. */
export function fileRows(path: string): FileRow[] {
  const ext = fileExt(path);
  const picture = elementFor(ext) === "img";
  const rows: FileRow[] = [];
  if (picture) rows.push("copy");
  rows.push("copyPath", "openAsProject", "showInFolder");
  if (picture && BACKGROUND_EXTENSIONS.includes(ext)) rows.push("background");
  rows.push("delete");
  return rows;
}
