# Third-party notices

This repository contains material from other projects:

- `src/bambuCa.ts`: Bambu Lab's printer certificate authorities, as published in
  [ha-bambulab](https://github.com/greghesp/ha-bambulab)
  (`custom_components/bambu_lab/pybambu/certs/`).
- `src/stages.ts`: the meanings of the printer's stage numbers, from ha-bambulab
  (`custom_components/bambu_lab/pybambu/const.py`), reworded.
- `src/unpublishedCodes.ts`: the H2D error codes without a published message, from ha-bambulab's error catalogue
  (`custom_components/bambu_lab/pybambu/hms_error_text/hms_en.json.gz`), checked against Bambu Lab's own H2D
  catalogue. Only the codes, no message texts.
- `test/fixtures/h2d.json` and `test/fixtures/h2d-external-spool.json`: sample H2D status reports from
  ha-bambulab (`custom_components/bambu_lab/pybambu/mock_data/`), with identifiers replaced.

All are distributed under this licence:

```text
MIT License

Copyright (c) 2023 ha-bambulab contributors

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
