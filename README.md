# MockPaper

Upload lecture notes (PDF, DOCX, PPTX, ZIP, TXT) and get a 20-25 question practice exam with answers.

## Run it
1. Install Node.js 18+ (nodejs.org)
2. In this folder: `npm install`
3. Copy `.env.example` to `.env` and paste your Anthropic API key
4. `npm start`  then open http://localhost:3000

## Files
- `server.js`: reads the uploaded files, sends the text to Claude, returns the questions
- `public/index.html`: the whole interface (upload, quiz, score, print)

## Notes
- Scanned PDFs (photos of pages) have no text, so they cannot be read.
- Only the first ~120,000 characters of text are used; long files are trimmed evenly.
- The API key stays on the server and is never sent to the browser.
