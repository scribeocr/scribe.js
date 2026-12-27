#!/usr/bin/env node

import { Command, InvalidArgumentError, Option } from 'commander';

import { normalizeFormats } from '../js/extractTextDir.js';
import {
  checkCLI,
  confCLI,
  debugCLI,
  detectPDFTypeCLI,
  evalInternalCLI, extractCLI, metadataCLI, overlayCLI, recognizeCLI, renderCLI, stripMetadataCLI, subsetCLI,
} from './cli.js';
import {
  detailsFieldsCLI, detailsGetCLI, detailsInitCLI, detailsListCLI, detailsPruneCLI, detailsSetCLI, detailsVerifyCLI,
} from './details.js';
import { parseModelOption, recognitionModels } from './recognitionModels.js';

const program = new Command();

/** @param {string} value @param {string[]} previous */
const collect = (value, previous) => [...previous, value];

/** @param {string} value */
const parseShare = (value) => {
  const share = Number(value);
  if (value.trim() === '' || !Number.isFinite(share) || share < 0 || share > 1) throw new InvalidArgumentError(`Expected a number from 0 to 1, not '${value}'.`);
  return share;
};

/** @param {string} value */
const parseLangs = (value) => {
  const langs = value.split('+');
  if (langs.some((code) => !/^\w+$/.test(code))) throw new InvalidArgumentError(`Expected language codes joined by '+', such as deu or eng+fra, not '${value}'.`);
  return langs;
};

const LANG_HELP = 'Language(s) of the document for the built-in engine, as Tesseract codes joined by "+" (e.g. deu or eng+fra). Default: eng.';

const details = program
  .command('details')
  .description('Read and write the details of a document library\'s documents (title, authors, date, type, publication, tags), kept in its details.json and never in the PDFs.');
details
  .command('list')
  .argument('<path>', 'The document library root, or a folder or file inside it.')
  .option('-w, --where <clause>', 'Keep documents matching field=value, field!=value, field>=value, field<=value, field>value, field<value or field~=text. Repeatable; every clause must hold.', collect, [])
  .addOption(new Option('-f, --format <format>', 'Output format.').choices(['table', 'json', 'csv']).default('table'))
  .option('--columns <keys>', 'Comma-separated field keys to show, for table and csv. Default: every field.')
  .option('--orphans', 'List only the records whose document is gone.')
  .description('List the documents under a document library root with their details.')
  .action(detailsListCLI);
details
  .command('get')
  .argument('<path>', 'The document library root, or a folder or file inside it.')
  .argument('<doc>', 'The document, as a path on disk or as its key under the root.')
  .description('Print one document\'s details as JSON.')
  .action(detailsGetCLI);
details
  .command('set')
  .argument('<root>', 'The document library root. A folder that is not one yet becomes one, keeping details where the desktop app would.')
  .argument('<doc>', 'The document, as a path on disk or as its key under the root.')
  .argument('<assignments...>', 'field=value sets a field, field+=value adds to a list, field-=value removes from one, field= clears. Several names or tags in one value are separated by ";"; an organization is written org:Name.')
  .description('Set a document\'s details.')
  .action(detailsSetCLI);
details
  .command('fields')
  .argument('<path>', 'The document library root, or a folder or file inside it.')
  .addOption(new Option('-f, --format <format>', 'Output format.').choices(['table', 'json']).default('table'))
  .description('List the fields a document library\'s details have.')
  .action(detailsFieldsCLI);
details
  .command('verify')
  .argument('<path>', 'The document library root, or a folder or file inside it.')
  .description('Fill in missing hashes, move records whose document moved, and report records whose document is gone.')
  .action(detailsVerifyCLI);
details
  .command('prune')
  .argument('<path>', 'The document library root, or a folder or file inside it.')
  .description('Drop the records whose document is gone.')
  .action(detailsPruneCLI);
details
  .command('init')
  .argument('<root>', 'The folder to make a document library root.')
  .option('--beside', 'Keep the details beside the documents, in <root>/.scribe/docs/, as the desktop app does under "Beside the documents". Without it they are kept where the desktop app keeps the folder\'s notes under "In this app".')
  .description('Make a folder a document library root that keeps details, and write an empty details.json where the desktop app would keep it.')
  .action(detailsInitCLI);

program
  .command('conf')
  .argument('<ocr_file>', 'Input OCR file.  Accepts .hocr and Abbyy .xml (with character-level data enabled).')
  .description('Calculate confidence metric for OCR data using existing confidence info in the provided data.')
  .action(confCLI);

program
  .command('check')
  .option('-w, --workers <number>', 'Number of workers to use. Default is up to 8.')
  .option('--lang <codes>', LANG_HELP, parseLangs)
  .argument('<files...>', 'Input PDF file and OCR file(s).  Accepts .hocr and Abbyy .xml (with character-level data enabled).')
  .description('Calculate confidence metric for OCR data by running Tesseract OCR and comparing results.')
  .action(checkCLI);

program
  .command('eval')
  .option('-w, --workers <number>', 'Number of workers to use. Default is up to 8.')
  .option('--lang <codes>', LANG_HELP, parseLangs)
  .argument('<files...>', 'Input PDF file and OCR file(s).  Accepts .hocr and Abbyy .xml (with character-level data enabled).')
  .description('Evaluate internal OCR engine by recognizing document (provided PDF file), and comparing to ground truth (provided OCR file).')
  .action(evalInternalCLI);

program
  .command('extract')
  .argument('<input_file>', 'Input PDF or text document (.txt, .docx, .md), or a directory with --dir (PDFs and images only).')
  .argument('[output]', 'Output file, or output directory with --dir. Defaults to <input>-text/ for --dir, else the current directory.')
  .option('-f, --format <list>', 'Output format, or a comma-separated list of formats written from one parse: pdf, hocr, docx, xlsx, txt, html, md, scribe (compressed session), json (uncompressed session). Default txt.', (value) => {
    try {
      return normalizeFormats(value);
    } catch (err) {
      throw new InvalidArgumentError(err instanceof Error ? err.message : String(err));
    }
  })
  .option('-r, --reflow', 'Reflow text by combining lines into paragraphs.')
  .option('-d, --dir', 'Process all supported files in the input directory.')
  .option('-R, --recursive', 'With --dir, recurse into subdirectories (output mirrors the input tree).')
  .option('-w, --workers <number>', 'With --dir, number of documents to process in parallel. Default 4.')
  .option('-l, --line-numbers', 'Prepend page:line numbers to each line (e.g. 0:5  text). Only applies to txt format.')
  .option('--char-boxes', 'Include per-character bounding boxes in scribe and json output (excluded by default; roughly halves file size). No effect on other formats.')
  .option('--overwrite', 'With --dir, overwrite existing output files instead of skipping them (directory extraction skips existing outputs by default; single-file extraction always overwrites).')
  .option('--skip-image-based', 'Skip image-based PDFs without text in input directory instead of writing an empty output file (--dir only).')
  .description('Extract existing text from a PDF file or directory and save in requested format (does not run OCR; use `recognize` for that).')
  .action(extractCLI);

program
  .command('overlay')
  .option('-o, --output <directory>', 'Directory for output file(s). Default is current directory.')
  .option('-v, --vis', 'Print OCR text visibly over provided PDF file with colors coded by confidence.')
  .option('-c, --conf', 'Print average confidence metric for document.')
  .option('-r, --robust', 'Generate confidence metrics by running Tesseract OCR and comparing, rather than using confidence info in provided data.')
  .option('-w, --workers <number>', 'Number of workers to use. Default is up to 8.')
  .option('--lang <codes>', `With --robust: ${LANG_HELP}`, parseLangs)
  .argument('<files...>', 'Input PDF file and OCR file(s).  Accepts .hocr and Abbyy .xml (with character-level data enabled).')
  .description('Add OCR data to provided PDF file and save result as PDF.')
  .action(overlayCLI);

program
  .command('recognize')
  .option('-o, --output <directory>', 'Directory for output file(s). Default is current directory.')
  .option('-v, --vis', 'Print OCR text visibly over provided PDF file with colors coded by confidence.')
  .option('-h, --hocr', 'Output .hocr intermediate data in addition to .pdf.')
  .option('-w, --workers <number>', 'Number of workers to use. Default is up to 8.')
  .option('--lang <codes>', LANG_HELP, parseLangs)
  .option('--model <name>', `Cloud recognition model. One of: ${Object.keys(recognitionModels).join(', ')}. Requires the matching @scribe.js/* adapter package. Default: built-in model.`)
  .option('-O, --model-option <key=value>', 'Option forwarded to the cloud model (e.g. --model-option region=us-east-1). Repeatable.', parseModelOption, {})
  .option('--local-adapters', 'Resolve --model from this repo\'s cloud-adapters/ tree instead of npm. For running from a scribe.js checkout. Also enabled by SCRIBE_LOCAL_ADAPTERS=1.')
  .addOption(new Option(
    '--ocr-pages <pages>',
    'Which pages to OCR. autoShallow: leave text-native docs alone, OCR only detected scanned sections; '
    + 'autoDeep (alias auto): also OCR lone image pages and image-borne text; all/none: every/no page.',
  ).choices(['all', 'auto', 'autoShallow', 'autoDeep', 'none']).default('autoShallow'))
  .option(
    '--min-ocr-accuracy <share>',
    'Keep a PDF\'s existing OCR text layer when its estimated word accuracy, from 0 to 1, reaches this bar, '
    + 'and recognize the document only when it falls short. The estimate reads English text alone, so it needs the default --lang eng. Default: off.',
    parseShare,
  )
  .argument('<files...>', 'Input PDF file and OCR file(s).  Accepts .hocr and Abbyy .xml (with character-level data enabled).')
  .description('Recognize text in PDF file using internal OCR engine or a cloud model.')
  .action(recognizeCLI);

program
  .command('render')
  .argument('<input_file>', 'Input PDF file.')
  .argument('[output]', 'Output directory for page images.', '.')
  .option('--dpi <number>', 'Render resolution in dots per inch.', '150')
  .option('--pages <range>', 'Comma/range list of 0-based pages to render (e.g. 0-4,7). Default: all.')
  .description('Render each page of a PDF to a PNG image.')
  .action(renderCLI);

program
  .command('subset')
  .argument('<input_file>', 'Input PDF file.')
  .argument('[output]', 'Output PDF file, or directory to write <stem>-p<pages>.pdf into.', '.')
  .option('--pages <range>', 'Comma/range list of 0-based pages to keep (e.g. 0-4,7).')
  .description('Write a new PDF containing only the selected pages of the input PDF.')
  .action(subsetCLI);

program
  .command('metadata')
  .argument('<pdf_file>', 'Input PDF file.')
  .option('--json', 'Emit the full metadata report as JSON.')
  .option('-o, --output <file>', 'With --json, write the report to this file instead of stdout.')
  .description('List every category of identifying metadata embedded in a PDF (does not modify the file).')
  .action(metadataCLI);

program
  .command('strip-metadata')
  .argument('<input_file>', 'Input PDF file.')
  .argument('[output]', 'Output PDF file, or directory to write <stem>-clean.pdf into.', '.')
  .option('--strip-tags', 'Also remove accessibility structure tags (kept by default).')
  .option('--strip-page-labels', 'Also remove page labels (kept by default).')
  .option('--strip-viewer-prefs', 'Also remove viewer preferences (kept by default).')
  .option('--drop-layers', 'Also drop optional-content (layer) configuration (kept by default).')
  .description('Write a privacy-cleaned copy of a PDF with identifying metadata removed; visible pages unchanged.')
  .action(stripMetadataCLI);

program
  .command('type')
  .argument('<pdf_file>', 'Input PDF file.')
  .argument('[output]', 'Output file path to save text.')
  .option('--ocr-accuracy', 'Also print the estimated word accuracy of an existing OCR text layer. Opens the document, which the default byte scan does not.')
  .description('Detect PDF file type (\'Text native\', \'Image + OCR text\', or \'Image native\').')
  .action(detectPDFTypeCLI);

program
  .command('debug')
  .option('-o, --output <directory>', 'Directory for output file(s). Default is current directory.')
  .argument('[output_dir]', 'Directory for output file(s).', '.')
  .option('--list <items>', 'Comma separated list of visualizations to include.', (value) => value.split(','))
  .argument('<files...>', 'Input PDF file and OCR file(s).  Accepts .hocr and Abbyy .xml (with character-level data enabled).')
  .description('Generate and write Tesseract debugging images.')
  .action(debugCLI);

// `parse` returns before an async action settles, so only `parseAsync` hands a command's rejection to this catch.
try {
  await program.parseAsync(process.argv);
} catch (err) {
  if (!['LanguageLoadError', 'PdfPasswordError'].includes(err?.name)) throw err;
  console.error(err.message);
  process.exitCode = 1;
}
