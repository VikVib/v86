"""Optimize the portable manager's disk read path and idle VGA redraws."""


def tune_storage(html):
    marker = '<script id="browseros-app">'
    if marker not in html:
        return html
    prefix, app = html.split(marker, 1)
    if "cachedSlice(start, end)" in app or "var ChunkImageSource = class" not in app:
        return html

    def change(old, new):
        nonlocal app
        if app.count(old) != 1:
            raise ValueError("Unexpected portable disk code: " + old.splitlines()[0])
        app = app.replace(old, new, 1)

    change(
        "      if (this.zeroDisk) return this.overlay(start2, new Uint8Array(length));",
        """      if (this.zeroDisk) return this.overlay(start2, new Uint8Array(length));
      if (this.base.chunkSource) {
        const bytes = this.base.cachedSlice(start2, start2 + length);
        if (!bytes) return void 0;
        this.stats.cacheHits++;
        // The guest and write overlay can modify the result.
        return this.overlay(start2, bytes.slice());
      }""",
    )
    change(
        """          const bytes = new Uint8Array(length);
          if (!this.zeroDisk) for (let pos = start2; pos < start2 + length; ) {
            const index = Math.floor(pos / this.blockSize), block = await this.readBlock(index), offset = pos - index * this.blockSize, count = Math.min(block.length - offset, start2 + length - pos);
            bytes.set(block.subarray(offset, offset + count), pos - start2);
            pos += count;
          }""",
        """          let bytes;
          if (this.base.chunkSource) {
            this.stats.baseReads++;
            this.stats.baseBytes += length;
            bytes = new Uint8Array(await this.base.slice(start2, start2 + length).arrayBuffer());
          } else {
            bytes = new Uint8Array(length);
            if (!this.zeroDisk && length) {
              const last = Math.floor((start2 + length - 1) / this.blockSize);
              // Read up to 512 KiB concurrently and keep memory use bounded.
              for (let first = Math.floor(start2 / this.blockSize); first <= last; first += 8) {
                const count = Math.min(8, last - first + 1);
                const blocks = await Promise.all(Array.from({ length: count }, (_, n) => this.readBlock(first + n)));
                for (let n = 0; n < count; n++) {
                  const origin = (first + n) * this.blockSize;
                  const from = Math.max(start2, origin), to = Math.min(start2 + length, origin + blocks[n].length);
                  bytes.set(blocks[n].subarray(from - origin, to - origin), from - start2);
                }
              }
            }
          }""",
    )
    change(
        """    async chunk(index) {
      if (this.cache.has(index)) {
        const value = this.cache.get(index);
        this.cache.delete(index);
        this.cache.set(index, value);
        return value;
      }""",
        """    cachedChunk(index) {
      const value = this.cache.get(index);
      if (value) {
        this.cache.delete(index);
        this.cache.set(index, value);
      }
      return value;
    }
    cachedSlice(start, end) {
      const index = Math.floor(start / IMAGE_CHUNK_BYTES);
      if (end > (index + 1) * IMAGE_CHUNK_BYTES) return null;
      const bytes = this.cachedChunk(index), offset = start % IMAGE_CHUNK_BYTES;
      return bytes?.subarray(offset, offset + end - start);
    }
    async chunk(index) {
      const cached = this.cachedChunk(index);
      if (cached) return cached;""",
    )
    change(
        "    overlay(start2, bytes) {\n      for",
        "    overlay(start2, bytes) {\n      if (!this.writes.blocks.size) return bytes;\n      for",
    )
    app = app.replace(
        '      this.reads = 0;\n    }\n    cachedChunk',
        '      this.reads = 0;\n      this.storageBytes = 0;\n    }\n    cachedChunk',
        1,
    ).replace(
        "        const bytes = new Uint8Array(await record.data.arrayBuffer());\n        this.cache.set(index, bytes);",
        "        const bytes = new Uint8Array(await record.data.arrayBuffer());\n"
        "        this.storageBytes += bytes.byteLength;\n        this.cache.set(index, bytes);",
        1,
    ).replace(
        'lines.push("Host image reads " + bytes(sum("baseBytes"))',
        'const hostBytes = devices.reduce((total, device) => total + (device.base.storageBytes ?? device.stats.baseBytes), 0);\n'
        '          lines.push("Host image reads " + bytes(hostBytes)',
        1,
    )
    custom = '<script id="browseros-custom-emulator">'
    head, bundled = prefix.split(custom, 1)
    bundled = bundled.replace(
        "else{this.vga_replot();this.vga_redraw();if(this.layers_dirty",
        "else{if(this.diff_plot_min<=this.diff_plot_max)this.vga_replot();"
        "if(this.diff_addr_min<=this.diff_addr_max)this.vga_redraw();if(this.layers_dirty",
        1,
    )
    return head + custom + bundled + marker + app
