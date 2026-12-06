import { splitGraphemes } from "./composer.js";

/** Private wizard input. Only the controller reads a secret; rendering receives fixed masking. */
export class ModelSetupInput {
  #clusters: string[] = [];
  #cursor = 0;
  #secret = false;
  #limit = 1024;
  begin(secret: boolean, initial = "", limit = 1024): void {
    this.clear();
    this.#secret = secret;
    this.#limit = limit;
    this.#clusters = splitGraphemes(initial);
    this.#cursor = this.#clusters.length;
  }
  clear(): void {
    this.#clusters.length = 0;
    this.#cursor = 0;
  }
  read(): string {
    return this.#clusters.join("");
  }
  display(ascii: boolean): string {
    if (this.#secret)
      return this.#clusters.length === 0
        ? ascii
          ? "[hidden]"
          : "（输入隐藏）"
        : ascii
          ? "[entered, hidden]"
          : "（已输入，隐藏）";
    return (
      this.#clusters.slice(0, this.#cursor).join("") +
      (ascii ? "|" : "▏") +
      this.#clusters.slice(this.#cursor).join("")
    );
  }
  insert(text: string): boolean {
    if (
      /[\u0000-\u001f\u007f]/u.test(text) ||
      Buffer.byteLength(this.read() + text, "utf8") > this.#limit
    )
      return false;
    const extra = splitGraphemes(text);
    this.#clusters.splice(this.#cursor, 0, ...extra);
    this.#cursor += extra.length;
    return true;
  }
  backspace(): void {
    if (this.#cursor === 0) return;
    this.#clusters.splice(--this.#cursor, 1);
  }
  deleteForward(): void {
    this.#clusters.splice(this.#cursor, 1);
  }
  move(direction: "left" | "right" | "home" | "end"): void {
    this.#cursor =
      direction === "home"
        ? 0
        : direction === "end"
          ? this.#clusters.length
          : Math.max(
              0,
              Math.min(this.#clusters.length, this.#cursor + (direction === "left" ? -1 : 1)),
            );
  }
}
