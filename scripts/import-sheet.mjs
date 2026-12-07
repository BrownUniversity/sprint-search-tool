import fs from "node:fs/promises";
import process from "node:process";
import { parse } from "csv-parse/sync";

import {
  clean,
  splitList,
  parseBoolean,
  isHttpsUrl,
  isHexColor,
  createSearchText
} from "./import-utils.mjs";

const SHEET_ID = "1ks63ew54RtEUyghnSu4DJIZTxqrikgkldc32qbmToyo";

// Tabs are addressed by gid (the number after "gid=" in the tab's URL), so
// renaming a tab is safe but deleting and recreating one requires updating
// its gid here. The names label errors in the publication report.
const SHEET_TABS = {
  production: {
    opportunities: { name: "Opportunities", gid: "0" },
    programs: { name: "Programs", gid: "716082224" },
    settings: { name: "Settings", gid: "1917967801" }
  },
  // `npm run import:staging` builds the staging preview entirely from its
  // own tabs, so any change can be previewed before it reaches the live site.
  staging: {
    opportunities: { name: "Staging", gid: "1009897759" },
    programs: { name: "Staging Programs", gid: "1197296639" },
    settings: { name: "Staging Settings", gid: "1058255931" }
  }
};

const isStaging = process.argv.includes("--staging");
const TABS = SHEET_TABS[isStaging ? "staging" : "production"];
const OPPORTUNITIES_TAB = TABS.opportunities.name;
const PROGRAMS_TAB = TABS.programs.name;
const SETTINGS_TAB = TABS.settings.name;
const DATA_DIR = isStaging ? "data/staging" : "data";
const DIRECTORY_PATH = `${DATA_DIR}/directory.json`;
const REPORT_PATH = `${DATA_DIR}/publication-report.md`;

const urls = {
  opportunities: sheetCsvUrl(TABS.opportunities.gid),
  programs: sheetCsvUrl(TABS.programs.gid),
  settings: sheetCsvUrl(TABS.settings.gid)
};

const errors = [];
const warnings = [];

try {
  const [
    opportunityRows,
    programRows,
    settingsRows
  ] = await Promise.all([
    fetchSheet(urls.opportunities, OPPORTUNITIES_TAB),
    fetchSheet(urls.programs, PROGRAMS_TAB),
    fetchSheet(urls.settings, SETTINGS_TAB)
  ]);

  requireHeaders(OPPORTUNITIES_TAB, opportunityRows, [
    "ID",
    "Published",
    "Organization",
    "Position/Project",
    "Program ID",
    "Link",
    "Field/Industry",
    "Keywords",
    "Location",
    "Modality"
  ]);

  requireHeaders(PROGRAMS_TAB, programRows, [
    "Program ID",
    "Program Name",
    "Main Color",
    "Program Link",
    "Display in Filter"
  ]);

  requireHeaders(SETTINGS_TAB, settingsRows, [
    "Key",
    "Value"
  ]);

  const programs = parsePrograms(programRows);
  const programMap = new Map(programs.map(program => [program.id, program]));
  const settings = parseSettings(settingsRows);
  const opportunities = parseOpportunities(opportunityRows, programMap);

  validateProgramUsage(opportunities, programs);

  // While a coming-soon message is set, opportunities are still validated but
  // left out of the published data, so they cannot be read before launch.
  const publishedOpportunities =
    settings.comingSoonMessage ? [] : opportunities;

  const output = {
    generatedAt: new Date().toISOString(),
    environment: isStaging ? "staging" : "production",
    source: "SPRINT Opportunity Directory Source",
    opportunityCount: publishedOpportunities.length,
    settings,
    opportunities: publishedOpportunities,
    programs
  };

  await fs.mkdir(DATA_DIR, { recursive: true });
  await writeReport();

  if (errors.length > 0) {
    await discardStagingData();
    printSummary(opportunities.length);
    process.exitCode = 1;
  } else {
    await fs.writeFile(
      DIRECTORY_PATH,
      `${JSON.stringify(output, null, 2)}\n`,
      "utf8"
    );

    printSummary(publishedOpportunities.length);

    if (settings.comingSoonMessage) {
      console.log(
        `coming_soon_message is set: ${opportunities.length} opportunities ` +
          "were validated but not published."
      );
    }
  }
} catch (error) {
  errors.push({
    sheet: "Import",
    row: null,
    field: null,
    message: error.message
  });

  await fs.mkdir(DATA_DIR, { recursive: true });
  await writeReport();
  await discardStagingData();
  printSummary(0);
  process.exitCode = 1;
}

// A failed staging import must not leave an older preview in place: the
// build shows the error report on the staging page when no data exists.
async function discardStagingData() {
  if (isStaging) {
    await fs.rm(DIRECTORY_PATH, { force: true });
  }
}

// The export endpoint returns every row. The gviz endpoint used previously
// omitted rows hidden by a filter applied in the sheet.
function sheetCsvUrl(gid) {
  return (
    `https://docs.google.com/spreadsheets/d/${SHEET_ID}/export` +
    `?format=csv&gid=${gid}`
  );
}

async function fetchSheet(url, sheetName) {
  const response = await fetch(url, {
    redirect: "follow",
    headers: {
      "user-agent": "Brown-SPRINT-Directory-Publisher/1.0"
    }
  });

  if (!response.ok) {
    throw new Error(
      `${sheetName} could not be downloaded: HTTP ${response.status}. ` +
        "Check that the spreadsheet is shared as \"Anyone with the link\" " +
        "and that the tab's gid in SHEET_TABS is current."
    );
  }

  const body = await response.text();

  if (!body.trim()) {
    throw new Error(`${sheetName} returned no data.`);
  }

  const rows = parse(body, {
    bom: true,
    columns: true,
    skip_empty_lines: true,
    relax_column_count: false,
    trim: false
  });

  if (!Array.isArray(rows)) {
    throw new Error(`${sheetName} did not produce a valid row set.`);
  }

  return rows;
}

function requireHeaders(sheetName, rows, requiredHeaders) {
  if (rows.length === 0) {
    errors.push({
      sheet: sheetName,
      row: 1,
      field: null,
      message: "The sheet contains no data rows."
    });

    return;
  }

  const headers = Object.keys(rows[0]);

  for (const required of requiredHeaders) {
    if (!headers.includes(required)) {
      errors.push({
        sheet: sheetName,
        row: 1,
        field: required,
        message: `Required column "${required}" is missing.`
      });
    }
  }
}

function parseSettings(rows) {
  const values = new Map();
  const requiredKeys = [
    "cycle_name",
    "program_overview_label",
    "program_overview_url"
  ];
  // When coming_soon_message has a value, the site shows only that message:
  // no opportunities, search, or filters.
  const optionalKeys = ["coming_soon_message"];
  const supportedKeys = new Set([...requiredKeys, ...optionalKeys]);

  rows.forEach((row, index) => {
    const rowNumber = index + 2;
    const key = clean(row.Key);
    const value = clean(row.Value);

    if (!key && !value) {
      return;
    }

    if (!key) {
      addError(
        SETTINGS_TAB,
        rowNumber,
        "Key",
        "A setting key is required."
      );
      return;
    }

    if (values.has(key)) {
      addError(
        SETTINGS_TAB,
        rowNumber,
        "Key",
        `Duplicate setting key "${key}".`
      );
      return;
    }

    if (!supportedKeys.has(key)) {
      addWarning(
        SETTINGS_TAB,
        rowNumber,
        "Key",
        `Unrecognized setting key "${key}".`
      );
    }

    values.set(key, value);
  });

  for (const requiredKey of requiredKeys) {
    if (!values.get(requiredKey)) {
      addError(
        SETTINGS_TAB,
        null,
        "Value",
        `Required setting "${requiredKey}" is missing or blank.`
      );
    }
  }

  const programOverviewUrl =
    values.get("program_overview_url") || "";

  if (
    programOverviewUrl &&
    !isHttpsUrl(programOverviewUrl)
  ) {
    addError(
      SETTINGS_TAB,
      null,
      "Value",
      "The program_overview_url setting must use HTTPS."
    );
  }

  return {
    cycleName: values.get("cycle_name") || "",
    programOverviewLabel:
      values.get("program_overview_label") || "",
    programOverviewUrl,
    comingSoonMessage: values.get("coming_soon_message") || ""
  };
}

function parsePrograms(rows) {
  const programs = [];
  const ids = new Set();

  rows.forEach((row, index) => {
    const rowNumber = index + 2;
    const id = clean(row["Program ID"]);
    const name = clean(row["Program Name"]);
    const mainColor = clean(row["Main Color"]).toUpperCase();
    const url = clean(row["Program Link"]);
    // Blank means Yes. "No" keeps a program's cards on the site but leaves
    // it out of the Program filter, e.g. for programs advertised by one card.
    const displayInFilterValue = clean(row["Display in Filter"]);
    const displayInFilter =
      !displayInFilterValue || parseBoolean(displayInFilterValue);

    if (!id && !name) {
      return;
    }

    requiredValue(PROGRAMS_TAB, rowNumber, "Program ID", id);
    requiredValue(PROGRAMS_TAB, rowNumber, "Program Name", name);

    if (ids.has(id)) {
      addError(
        PROGRAMS_TAB,
        rowNumber,
        "Program ID",
        `Duplicate Program ID "${id}".`
      );
    }

    ids.add(id);

    if (!isHexColor(mainColor)) {
      addError(
        PROGRAMS_TAB,
        rowNumber,
        "Main Color",
        `Expected a six-digit hex color; received "${mainColor}".`
      );
    }

    if (url && !isHttpsUrl(url)) {
      addError(
        PROGRAMS_TAB,
        rowNumber,
        "Program Link",
        "Program links must use HTTPS."
      );
    }

    programs.push({
      id,
      name,
      mainColor,
      url,
      displayInFilter
    });
  });

  if (programs.length === 0) {
    addError(PROGRAMS_TAB, null, null, "No programs were found.");
  }

  return programs;
}

function parseOpportunities(rows, programMap) {
  const opportunities = [];
  const ids = new Set();

  rows.forEach((row, index) => {
    const rowNumber = index + 2;

    if (!parseBoolean(row.Published)) {
      return;
    }

    const id = clean(row.ID);
    const organization = clean(row.Organization);
    const title = clean(row["Position/Project"]);
    const programId = clean(row["Program ID"]);
    const url = clean(row.Link);
    const fields = splitList(row["Field/Industry"]);
    const keywords = splitList(row.Keywords);
    const locations = splitList(row.Location);
    const modalities = splitList(row.Modality);

    requiredValue(OPPORTUNITIES_TAB, rowNumber, "ID", id);
    requiredValue(
      OPPORTUNITIES_TAB,
      rowNumber,
      "Organization",
      organization
    );
    requiredValue(
      OPPORTUNITIES_TAB,
      rowNumber,
      "Position/Project",
      title
    );
    requiredValue(
      OPPORTUNITIES_TAB,
      rowNumber,
      "Program ID",
      programId
    );
    requiredValue(OPPORTUNITIES_TAB, rowNumber, "Link", url);

    if (id && ids.has(id)) {
      addError(
        OPPORTUNITIES_TAB,
        rowNumber,
        "ID",
        `Duplicate opportunity ID "${id}".`
      );
    }

    ids.add(id);

    if (url && !isHttpsUrl(url)) {
      addError(
        OPPORTUNITIES_TAB,
        rowNumber,
        "Link",
        "Opportunity links must use HTTPS."
      );
    }

    const program = programMap.get(programId);

    if (programId && !program) {
      addError(
        OPPORTUNITIES_TAB,
        rowNumber,
        "Program ID",
        `Unknown Program ID "${programId}".`
      );
    }

    if (fields.length === 0 && keywords.length === 0) {
      addWarning(
        OPPORTUNITIES_TAB,
        rowNumber,
        "Field/Industry",
        "Opportunity has no fields or keywords."
      );
    }

    const opportunity = {
      id,
      organization,
      title,
      programId,
      url,
      fields,
      keywords,
      locations,
      modalities
    };

    opportunity.searchText = createSearchText(
      opportunity,
      program?.name || ""
    );

    opportunities.push(opportunity);
  });

  if (opportunities.length === 0) {
    addError(
      OPPORTUNITIES_TAB,
      null,
      null,
      "No published opportunities were found."
    );
  }

  return opportunities;
}

function validateProgramUsage(opportunities, programs) {
  const usedProgramIds = new Set(
    opportunities.map(opportunity => opportunity.programId)
  );

  for (const program of programs) {
    if (!usedProgramIds.has(program.id)) {
      addWarning(
        PROGRAMS_TAB,
        null,
        "Program ID",
        `Program "${program.name}" has no published opportunities ` +
          "and will not appear on the site."
      );
    }
  }
}

function requiredValue(sheet, row, field, value) {
  if (!value) {
    addError(sheet, row, field, "A value is required.");
  }
}

function addError(sheet, row, field, message) {
  errors.push({ sheet, row, field, message });
}

function addWarning(sheet, row, field, message) {
  warnings.push({ sheet, row, field, message });
}

async function writeReport() {
  const lines = [
    `# SPRINT ${isStaging ? "staging " : ""}directory publication report`,
    "",
    `Generated: ${new Date().toISOString()}`,
    "",
    `- Errors: ${errors.length}`,
    `- Warnings: ${warnings.length}`,
    ""
  ];

  if (errors.length > 0) {
    lines.push("## Errors", "");

    errors.forEach(item => {
      lines.push(`- ${formatIssue(item)}`);
    });

    lines.push("");
  }

  if (warnings.length > 0) {
    lines.push("## Warnings", "");

    warnings.forEach(item => {
      lines.push(`- ${formatIssue(item)}`);
    });

    lines.push("");
  }

  if (errors.length === 0 && warnings.length === 0) {
    lines.push("No errors or warnings were found.", "");
  }

  await fs.writeFile(
    REPORT_PATH,
    `${lines.join("\n")}\n`,
    "utf8"
  );

  if (process.env.GITHUB_STEP_SUMMARY) {
    await fs.appendFile(
      process.env.GITHUB_STEP_SUMMARY,
      `${lines.join("\n")}\n`,
      "utf8"
    );
  }
}

function formatIssue(item) {
  const location = [
    item.sheet,
    item.row ? `row ${item.row}` : null,
    item.field || null
  ].filter(Boolean).join(" — ");

  return `**${location}:** ${item.message}`;
}

function printSummary(opportunityCount) {
  console.log("");
  console.log(`SPRINT ${isStaging ? "staging " : ""}directory import`);
  console.log(`Published opportunities: ${opportunityCount}`);
  console.log(`Errors: ${errors.length}`);
  console.log(`Warnings: ${warnings.length}`);

  errors.forEach(item => {
    console.error(`ERROR: ${formatIssue(item)}`);
  });

  warnings.forEach(item => {
    console.warn(`WARNING: ${formatIssue(item)}`);
  });
}
