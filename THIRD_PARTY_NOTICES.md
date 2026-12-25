# Third-Party Notices

Tiny Bunny builds upon and interoperates with the following upstream open-source projects. The root [MIT License](LICENSE) does not replace or relicense any upstream or third-party component.

## 1. MiniMax Code (`MiniMax-AI/minimax-code`)

- **Repository**: https://github.com/MiniMax-AI/minimax-code
- **Pinned baseline commit**: `83d6ef829e74471eef2ab0adfac9fad361c71967`
- **Copyright**: Copyright (c) 2026 MiniMax Code
- **First-party license**: MIT License

```text
MIT License

Copyright (c) 2026 MiniMax Code

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

### Retained Third-Party Components Inside `minimax-code`

Per upstream `LICENSE-STATUS.md` and `THIRD_PARTY_NOTICES.md`, distributions incorporating `minimax-code` must retain the separate licenses and notices of its bundled third-party components, including:

- **Sandbox Runtime (`third_party/sandbox-runtime`)**: Apache License 2.0 (retains upstream copyright and modification notices).
- **Pi (`third_party/pi-mono`) & derived terminal code**: MIT License.
- **models.dev catalog snapshot**: MIT License.
- **QuickJS / quickjs-emscripten**: MIT License; **Mediabunny**: MPL-2.0.
- **Stream loop & BYOK key-rotation safeguards**: MIT License (see upstream package-level `THIRD_PARTY_NOTICES.md`).
- **npm dependencies**: governed by their respective licenses recorded in upstream lockfiles and dependency manifests.

## 2. MiniMax Code MiniApps Specification (`MiniMax-Code-MiniApps`)

- Compatibility target for MiniApp package contracts, page bridge APIs (`window.mcode.miniapp`), and agent APIs (`3.1.x`). Original specification and official plugins remain subject to their respective upstream licenses and notices.
