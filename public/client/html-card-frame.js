/** Run card scripts in an opaque origin without granting access to the board. */
export function htmlFrame(content, title) {
  const frame = document.createElement("iframe");
  frame.title = title;
  frame.setAttribute("sandbox", "allow-scripts");
  frame.srcdoc = content;
  return frame;
}
