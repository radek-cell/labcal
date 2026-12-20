(window.LabCalBuild = window.LabCalBuild || {})['labcal_jobsheet.js'] = 'v1.653';  // file version — see labcal_build.js
/* ---------------------------------------------------------------------
   LabCal — shared jobsheet module
   ---------------------------------------------------------------------
   Load the jobsheet ONCE on the calibration page. It parses the equipment
   list, keeps it as the day's worklist, and hands each device off to the
   right worksheet with the header already filled in.

   The parser below is lifted verbatim from the worksheets, where it has
   been proven against four different jobsheet layouts (Formats A-D plus a
   generic fallback). Nothing about the parsing logic has been changed.

   Storage:  localStorage
             labcal.jobsheet.current  — parsed sheet + per-device progress
             labcal.jobsheet.handoff  — the one device a worksheet should load
             labcal.jobsheet.routes   — learned model -> worksheet mapping

   Requires pdf.js (window.pdfjsLib) on any page that parses a PDF.
   --------------------------------------------------------------------- */
(function (global) {
  'use strict';

  var KEY_CURRENT = 'labcal.jobsheet.current';
  var KEY_HANDOFF = 'labcal.jobsheet.handoff';
  var KEY_ROUTES  = 'labcal.jobsheet.routes';
  var KEY_PROGRESS = 'labcal.jobsheet.progress';
  var KEY_EXTRA = 'labcal.jobsheet.extra';   // units added on site, per job
  var KEY_LINK  = 'labcal.jobsheet.link';    // which unit the open worksheet belongs to
  var KEY_DUPOK = 'labcal.jobsheet.dupok';   // duplicates the engineer confirmed are genuine
  var KEY_FIXES = 'labcal.jobsheet.fixes';   // corrections to a jobsheet's own data
  var KEY_JOBS = 'labcal.jobsheet.jobs';     // every job, keyed by reference
  var KEY_ACTIVE = 'labcal.jobsheet.active'; // which job is open
  var KEY_BIN = 'labcal.jobsheet.bin';       // v1.584: deleted jobs, kept BIN_DAYS
  var BIN_DAYS = 30;
  var CHANGE_EVENT = 'labcal-jobsheet-changed';

  // ===================================================================
  // PARSER (verbatim from the worksheets)
  // ===================================================================
  function mergeOrdinalSuperscripts(items){
    // v1.549: "3rd", "1st", "2nd", "4th"... Jobsheets print the suffix as a
    // raised (superscript) "rd". pdf.js returns it as a separate piece sitting
    // a few points higher, so it was grouped as a line of its own and ended up
    // in front of the text: "Medical Room, 3rd Floor" came out as
    // "rd Medical Room, 3 Floor". Glue any lone st/nd/rd/th that sits right
    // after a number (touching it horizontally, level with or slightly above
    // it) back onto that number before the lines are built.
    const list=(items||[]).map(it=>Object.assign({}, it));
    const dropped=new Set();
    list.forEach((s,i)=>{
      if(!s || typeof s.str!=='string' || !/^\s*(st|nd|rd|th)\s*$/i.test(s.str) || !s.transform) return;
      const sx=s.transform[4], sy=s.transform[5];
      let best=-1, bestGap=Infinity;
      list.forEach((b,j)=>{
        if(j===i || dropped.has(j) || !b || typeof b.str!=='string' || !b.transform) return;
        if(!/\d\s*$/.test(b.str)) return;
        const end=b.transform[4]+(b.width||0);
        const gap=sx-end, dy=sy-b.transform[5];
        if(gap<-4 || gap>3 || dy<-0.5 || dy>8) return;
        if(Math.abs(gap)<bestGap){ bestGap=Math.abs(gap); best=j; }
      });
      if(best<0) return;
      const b=list[best];
      b.str=b.str.replace(/\s+$/,'')+s.str.trim();
      b.width=Math.max(b.width||0, sx+(s.width||0)-b.transform[4]);
      dropped.add(i);
    });
    return list.filter((_,i)=>!dropped.has(i));
  }
  async function pdfToRows(file){
    const buf=await file.arrayBuffer();
    const pdf=await pdfjsLib.getDocument({data:buf}).promise;
    const rows=[];
    for(let p=1;p<=pdf.numPages;p++){
      const page=await pdf.getPage(p);
      const content=await page.getTextContent();
      const byY={};
      mergeOrdinalSuperscripts(content.items).forEach(it=>{
        if(!it.str || !it.str.trim()) return;
        const y=Math.round(it.transform[5]);
        let key=null;
        for(const k of Object.keys(byY)){ if(Math.abs(Number(k)-y)<=3){ key=k; break; } }
        if(key===null) key=String(y);
        (byY[key]=byY[key]||[]).push({x:it.transform[4],str:it.str,w:it.width||0});
      });
      Object.keys(byY).map(Number).sort((a,b)=>b-a).forEach(y=>{
        const items=glueSeparators(byY[String(y)].sort((a,b)=>a.x-b.x));
        const text=items.map(o=>o.str).join(' ').replace(/\s+/g,' ').trim();
        if(text) rows.push({page:p,y,items,text});
      });
    }
    return rows;
  }
  // v1.561: the PDF text engine returns a hyphen or slash as its OWN piece
  // of text even when it is part of a code: "731405033248PW" + "-" (touching,
  // no space). That lone "-" then fell into the next column and the serial
  // was stitched to its wrapped tail as "731405033248PWLC" instead of
  // "731405033248PW-LC". Glue a separator back onto the text it touches.
  // Only when there is no gap (≤1 pt) — "Rowlands Pharmacy - 1002" has real
  // spaces (≈2.5 pt) and stays as it is.
  function glueSeparators(items){
    const TOUCH=1;
    const out=[];
    for(let i=0;i<items.length;i++){
      const it=items[i], prev=out[out.length-1];
      const isSep=/^[-\u2010-\u2013\/]$/.test(String(it.str||'').trim());
      const endOf=o=>o.x+(o.w||0);
      if(isSep && prev && prev.w && Math.abs(it.x-endOf(prev))<=TOUCH){
        prev.str=String(prev.str).replace(/\s+$/,'')+String(it.str).trim();
        prev.w=endOf(it)-prev.x;
        // and the text straight after it, if that touches too ("E-mail", "UCR10-200")
        const next=items[i+1];
        if(next && it.w && Math.abs(next.x-endOf(it))<=TOUCH && !/^[-\u2010-\u2013\/]$/.test(String(next.str||'').trim())){
          prev.str+=String(next.str).replace(/^\s+/,'');
          prev.w=endOf(next)-prev.x;
          i++;
        }
        continue;
      }
      // v1.639: a word the PDF cut into two touching pieces ("Leighton H" + "ospital",
      // gap 0) is one word again — only when the second piece starts in lower case
      if (prev && prev.w && it.w && Math.abs(it.x - endOf(prev)) <= 0.5 &&
          /[A-Za-z]$/.test(String(prev.str)) && /^[a-z]/.test(String(it.str))) {
        prev.str = String(prev.str) + String(it.str);
        prev.w = endOf(it) - prev.x;
        continue;
      }
      out.push(Object.assign({},it));
    }
    return out;
  }
  function findItemX(items,word){
    const w=word.toLowerCase();
    // startsWith handles cases where the PDF text engine merges adjacent
    // header words into one run, e.g. "Model" + "No" -> a single item "Model No"
    const it=items.find(i=>{
      const s=i.str.toLowerCase().trim();
      return s===w || s.startsWith(w+' ') || s.startsWith(w);
    });
    if(it) return it.x;
    // Some PDFs' embedded fonts cause the browser's text engine to split a
    // single word mid-letter across 2-3 separate items (e.g. "Serial" comes
    // out as "Ser" + "ial"). Try concatenating a few consecutive items and
    // matching the word at the start of that combined string.
    for(let i=0;i<items.length;i++){
      let combined='';
      for(let j=i;j<Math.min(i+4,items.length);j++){
        combined+=items[j].str;
        if(combined.toLowerCase().startsWith(w)) return items[i].x;
        if(combined.length>=w.length+4) break;
      }
    }
    return null;
  }
  function leadingWordX(items,word){
    const x=findItemX(items,word);
    if(x==null || !items.length) return null;
    const minX=Math.min(...items.map(it=>it.x));
    return Math.abs(x-minX)<3 ? x : null;
  }
  // Put each text run in a column.
  //
  // Headers are LEFT-aligned but the values under them are CENTRED, so a
  // value's starting x moves left as the text gets longer. Matching on the
  // start alone therefore breaks for long values: on a real Labcold jobsheet
  // the Serial and Location headers sit at x=191.9 and x=363.2, so anything
  // starting left of their midpoint (277.55) is read as a serial — and
  // "Dispensary L7 Aisle 1 Unchecked Items Fridge 2" starts at 276.9. It lost
  // by 0.65 of a point, and the location was swallowed into the serial cell.
  //
  // So look at the span the text actually covers first. That long location
  // runs 276.9 -> 488.3, which straddles the Location header and comes nowhere
  // near the Serial one. A value that covers exactly one header belongs to it,
  // whatever alignment the sheet uses — a left-aligned value starts on its own
  // header, a centred one grows out across it. Only when the span settles
  // nothing (no header covered, or several) do we fall back to the old
  // nearest-start test, which is also what happens when the PDF gives us no
  // width to work with.
  function classifyRowToColumns(items,anchors,maxDist){
    const cols={};
    const put=(key,str)=>{ cols[key]=(cols[key]?cols[key]+' ':'')+str; };
    items.forEach(it=>{
      const w=Number(it.w)||0;
      if(w>0){
        const covered=anchors.filter(a=>a.x>=it.x && a.x<=it.x+w);
        if(covered.length===1){ put(covered[0].key,it.str); return; }
      }
      let best=null,bestD=Infinity;
      anchors.forEach(a=>{ const d=Math.abs(it.x-a.x); if(d<bestD){bestD=d;best=a;} });
      if(best && bestD<=maxDist) put(best.key,it.str);
    });
    return cols;
  }
  // Fallback when column-anchor matching fails to find a model value: strip
  // known dates and the already-identified serial(s) from the row text, and
  // take what's left over as the model code.
  function guessModelFromText(rowText,knownValues){
    let t=rowText.replace(/\d{2}\/\d{2}\/\d{4}/g,' ');
    (knownValues||[]).filter(Boolean).forEach(v=>{ t=t.split(v).join(' '); });
    const tokens=t.split(/\s+/).filter(Boolean);
    const candidate=tokens.find(tok=>/[A-Za-z]/.test(tok) && /\d/.test(tok) && tok.length>=4);
    return candidate||(tokens[0]||'');
  }
  function isBoilerplateLine(text){
    return /^labcold limited$/i.test(text) ||
      /^cherrywood$/i.test(text) ||
      /^chineham park$/i.test(text) ||
      /^basingstoke$/i.test(text) ||
      /^hants$/i.test(text) ||
      /^rg24\s*8wf$/i.test(text) ||
      /^registered in england/i.test(text) ||
      /^vat ref\.?\s*no\.?/i.test(text) ||
      /^sales tel:/i.test(text) ||
      /^e-mail:/i.test(text);
  }
  // v1.630 (Radek, ENQ145764 Alder Hey): a row the office has not filled in
  // yet — "TBC  TBC  CCU / HDU  Clean Store". It is a real unit to calibrate;
  // model and serial are read from the plate on site.
  function isTbcText(v){
    return /^(tbc|tba|tbd|t\.b\.c\.?|unknown|not known)$/i.test(String(v||'').trim());
  }
  // v1.630: a "Zone / Floor" column between Serial and Location. It is not
  // wanted on the certificate, but without a column of its own its text was
  // glued onto the serial ("18800899_2001141 Zone 1 / 4th"). Give it an
  // anchor so the text has somewhere to go; the value is kept only as
  // device.zone (to recognise units stored with the glued serial).
  function addZoneAnchor(hdrItems,anchors){
    let zoneX=findItemX(hdrItems,'zone');
    if(zoneX==null) zoneX=findItemX(hdrItems,'floor');
    if(zoneX!=null && anchors.every(a=>Math.abs(a.x-zoneX)>3)) anchors.push({key:'zone',x:zoneX});
  }
  function parseJobsheetRows(rowsIn){
    // Every page repeats the same Labcold letterhead/footer block. When a
    // table or section runs past the bottom of a page, that boilerplate would
    // otherwise get scanned as if it were more table rows or section content.
    const rows=rowsIn.filter(r=>!isBoilerplateLine(r.text));
    const texts=rows.map(r=>r.text);
    const devices=[];

    // Format A / C: single-line 3-column header — "Model Serial Location" or
    // "Serial No Model No Type" (maintenance route jobsheets), or "Model No
    // Serial Department" (single-unit jobsheets), or "Serial Equipment #
    // Location" (asset-tag jobsheets with no true model number). Column order
    // and the exact label on the 2nd/3rd columns vary between jobsheets, so we
    // match Model OR Equipment for the 2nd column, and Location/Department/Type
    // for the 3rd, looking up each column's x position independently (order on
    // the page doesn't matter for that).
    const hdrAIdx=rows.findIndex(r=>{
      const items=r.items;
      const hasModel=findItemX(items,'model')!=null;
      const hasEquip=findItemX(items,'equipment')!=null;
      const hasSerial=findItemX(items,'serial')!=null;
      const hasLoc=findItemX(items,'location')!=null || findItemX(items,'department')!=null || findItemX(items,'type')!=null;
      return (hasModel||hasEquip) && hasSerial && hasLoc;
    });
    if(hdrAIdx!==-1){
      const hdrItems=rows[hdrAIdx].items;
      const anchors=[];
      let modelX=findItemX(hdrItems,'Model');
      let modelColIsEquipment=false;
      if(modelX==null){ modelX=findItemX(hdrItems,'Equipment'); modelColIsEquipment=true; }
      if(modelX!=null) anchors.push({key:'model',x:modelX});
      const serialX=findItemX(hdrItems,'Serial'); if(serialX!=null) anchors.push({key:'serial',x:serialX});
      let locationX=findItemX(hdrItems,'Location');
      if(locationX==null) locationX=findItemX(hdrItems,'Department');
      if(locationX==null) locationX=findItemX(hdrItems,'Type');
      if(locationX!=null) anchors.push({key:'location',x:locationX});
      addZoneAnchor(hdrItems,anchors);   // v1.630
      const locationFragments=[];
      for(let i=hdrAIdx+1;i<rows.length;i++){
        const t=texts[i];
        if(!t || /^customer\b/i.test(t)) break;
        // x-anchored classification handles model/location values that contain
        // spaces (e.g. "LEC - LSR151UK", "Research & Development Clinic Room"),
        // which a plain whitespace split would break apart incorrectly.
        const cols=classifyRowToColumns(rows[i].items,anchors,300);
        const modelOrEquip=(cols.model||'').trim();
        const serial=(cols.serial||'').trim();
        const location=(cols.location||'').trim();
        if(location) locationFragments.push(location);
        if(!modelOrEquip && !serial){
          // No model/serial on this line — likely a wrapped continuation line
          // of a single Location cell that's vertically merged across several
          // device rows (one shared site description spanning many units).
          // Skip it rather than stopping the whole table scan.
          // v1.633 (Radek, ENQ145604 Spire Regency): it can also be the second
          // line of ONE unit's long location ("…/00. Ground/Consulting" +
          // "Suite/Treatment Room 2"). Add it to the unit above — only when
          // that unit already has a location of its own, so a unit left empty
          // by a merged cell stays empty and the merged-cell rule below
          // counts exactly as before.
          if(location && devices.length){
            const last=devices[devices.length-1];
            if(last.location) last.location=(last.location+' '+location).replace(/\s+/g,' ').trim();
          }
          continue;
        }
        // v1.630: "TBC / TBC" is a unit without its details yet, not the end
        // of the table — the list used to stop here (11 of 30 units read).
        if(isTbcText(serial) && (!modelOrEquip || isTbcText(modelOrEquip) || /\d/.test(modelOrEquip))){
          const tbcDevice={model:(modelColIsEquipment||isTbcText(modelOrEquip))?'':modelOrEquip,serial:'',location,tbc:true};
          if((cols.zone||'').trim()) tbcDevice.zone=cols.zone.trim();
          devices.push(tbcDevice);
          continue;
        }
        // v1.633 (Radek, ENQ145604 Spire Regency): a note under a unit —
        // "Asset no to be confirmed" — sits in the Serial column with no
        // model. It is not a unit and not the end of the table (the list used
        // to stop here: 3 of 10 units read). A row WITH a model but a serial
        // without digits still ends the table, as before.
        if(!/\d/.test(serial)){
          if(!modelOrEquip) continue;
          break;
        }
        const device={model:modelColIsEquipment?'':(isTbcText(modelOrEquip)?'':modelOrEquip),serial,location};
        if(modelColIsEquipment) device.equipment=modelOrEquip;
        if((cols.zone||'').trim()) device.zone=cols.zone.trim();
        devices.push(device);
      }
      // If a location cell is merged across rows, most/all devices will have
      // come out with an empty or only-partial location. Reassemble the full
      // text from every fragment seen in the table and apply it uniformly.
      //
      // Only when MOST rows came out empty, though. A merged cell leaves
      // nearly every row without a location; one blank cell in an otherwise
      // well-filled column is just a blank cell. Treating that as a merge
      // pasted all thirteen locations onto all fourteen units of a 14-unit
      // job — every unit reading "Dispensary L7 Checked Items Fridge 1
      // PharmaC Counter M1 ..." — which destroys good data to paper over one
      // missing cell. Leave the one gap for the engineer to fill instead.
      const mergedLocation=locationFragments.join(' ').replace(/\s+/g,' ').trim();
      const withOwnLocation=devices.filter(d=>d.location).length;
      if(mergedLocation && devices.length && withOwnLocation*3<=devices.length){
        devices.forEach(d=>{ d.location=mergedLocation; });
      }
    }

    // Format B: "Labcold S/Number | Non Labcold S/Number | Model No | Type | Warranty End Date | Maintenance End Date" (single-unit breakdown jobsheets)
    if(!devices.length){
      // Header wording is always split as "Labcold S/Number", "Non Labcold S/Number",
      // "Model No", "Warranty End Date", "Maintenance End Date" — but different PDFs
      // wrap the line breaks differently (sometimes "No"/"Date" fall onto a second
      // continuation line, sometimes not). Detecting by first-word items on a single
      // row is robust to all the wrapping variants seen so far.
      const hdrBIdx=rows.findIndex(r=>{
        const items=r.items;
        const hasLabcold=findItemX(items,'labcold')!=null;
        const hasModel=findItemX(items,'model')!=null;
        const hasWarranty=findItemX(items,'warranty')!=null;
        const hasMaintenance=findItemX(items,'maintenance')!=null;
        return hasLabcold && hasModel && hasWarranty && hasMaintenance;
      });
      if(hdrBIdx!==-1){
        const hdrItems=rows[hdrBIdx].items;
        const anchors=[];
        const labcoldX=findItemX(hdrItems,'Labcold'); if(labcoldX!=null) anchors.push({key:'serial',x:labcoldX});
        const nonX=findItemX(hdrItems,'Non'); if(nonX!=null) anchors.push({key:'serial2',x:nonX});
        const modelX=findItemX(hdrItems,'Model'); if(modelX!=null) anchors.push({key:'model',x:modelX});
        const typeX=findItemX(hdrItems,'Type'); if(typeX!=null) anchors.push({key:'type',x:typeX});
        const warrantyX=findItemX(hdrItems,'Warranty'); if(warrantyX!=null) anchors.push({key:'warranty',x:warrantyX});
        const maintX=findItemX(hdrItems,'Maintenance'); if(maintX!=null) anchors.push({key:'maintenance',x:maintX});
        // Skip any further header continuation lines (e.g. "S/Number S/Number",
        // "S/Number No Date Date") — these never contain digits, unlike the
        // actual data row (serial numbers, dates) that follows them.
        let i=hdrBIdx+1;
        while(i<rows.length && texts[i] && !/\d/.test(texts[i]) && !/^customer\b/i.test(texts[i])) i++;
        for(;i<rows.length;i++){
          const t=texts[i];
          if(!t || /^customer\b/i.test(t)) break;
          const cols=classifyRowToColumns(rows[i].items,anchors,60);
          let model=(cols.model||'').trim();
          let serial=(cols.serial||cols.serial2||'').trim();
          if(!model && !serial) break;
          // v1.639 (ENQ146211): a model too long for its column wraps onto the next
          // line ("IBB-" / "RDBB2320MD") — that line has only the model, no serial
          // and no dates: it is the rest of the unit above, not a second unit.
          if(model && !serial && !(cols.warranty||'').trim() && !(cols.maintenance||'').trim() && devices.length){
            const last=devices[devices.length-1];
            last.model=/[-\/]$/.test(last.model) ? last.model+model : (last.model+' '+model).trim();
            continue;
          }
          if(!model) model=guessModelFromText(t,[serial]);
          if(!serial) serial=guessModelFromText(t,[model]);
          devices.push({model,serial,location:''});
        }
      }
    }

    // Format D: generic fallback for any jobsheet layout not matched above.
    // Rather than requiring an exact known header wording, this looks for any
    // row containing a serial-like column ("Serial", "S/Number") together with
    // a model-like column ("Model", "Equipment") — whatever labels the third
    // (location-ish) column uses, if any, are picked up too. This is what
    // catches new/unseen jobsheet layouts without needing a dedicated branch
    // for each one.
    if(!devices.length){
      const hdrDIdx=rows.findIndex(r=>{
        const items=r.items;
        const hasSerial=findItemX(items,'serial')!=null || findItemX(items,'s/number')!=null;
        const hasModel=findItemX(items,'model')!=null || findItemX(items,'equipment')!=null;
        return hasSerial && hasModel;
      });
      if(hdrDIdx!==-1){
        const hdrItems=rows[hdrDIdx].items;
        const anchors=[];
        let serialX=findItemX(hdrItems,'serial');
        if(serialX==null) serialX=findItemX(hdrItems,'s/number');
        if(serialX!=null) anchors.push({key:'serial',x:serialX});
        let modelX=findItemX(hdrItems,'model');
        const modelColIsEquipment=modelX==null;
        if(modelX==null) modelX=findItemX(hdrItems,'equipment');
        if(modelX!=null) anchors.push({key:'model',x:modelX});
        let locationX=findItemX(hdrItems,'Location');
        if(locationX==null) locationX=findItemX(hdrItems,'Department');
        if(locationX==null) locationX=findItemX(hdrItems,'Type');
        if(locationX!=null) anchors.push({key:'location',x:locationX});
        addZoneAnchor(hdrItems,anchors);   // v1.630
        const locationFragments=[];
        let i=hdrDIdx+1;
        while(i<rows.length && texts[i] && !/\d/.test(texts[i]) && !/^customer\b/i.test(texts[i])) i++;
        for(;i<rows.length;i++){
          const t=texts[i];
          if(!t || /^customer\b/i.test(t)) break;
          const cols=classifyRowToColumns(rows[i].items,anchors,300);
          const modelOrEquip=(cols.model||'').trim();
          const serial=(cols.serial||'').trim();
          const location=(cols.location||'').trim();
          if(location) locationFragments.push(location);
          if(!modelOrEquip && !serial) continue;
          if(!/\d/.test(serial) && !/\d/.test(modelOrEquip)) break;
          const device={model:modelColIsEquipment?'':modelOrEquip,serial,location};
          if(modelColIsEquipment) device.equipment=modelOrEquip;
          devices.push(device);
        }
        // Same majority test as Format A above: only a genuinely merged
        // cell (most rows empty) may overwrite locations that did parse.
        const mergedLocation=locationFragments.join(' ').replace(/\s+/g,' ').trim();
        const withOwnLocation=devices.filter(d=>d.location).length;
        if(mergedLocation && devices.length && withOwnLocation*3<=devices.length){
          devices.forEach(d=>{ d.location=mergedLocation; });
        }
      }
    }

    let customer='',callNumber='',callDate='',visitDate='',address='',department='';
    const custHeaderIdx=rows.findIndex(r=>leadingWordX(r.items,'customer')!=null);
    if(custHeaderIdx!==-1 && texts[custHeaderIdx+1]){
      const dl=texts[custHeaderIdx+1];
      const dateM=dl.match(/(\d{2}\/\d{2}\/\d{4}\s+\d{1,2}:\d{2})/);
      const lastToken=dl.match(/(\S+)\s*$/);
      if(lastToken) callNumber=lastToken[1];
      if(dateM){ callDate=dateM[1]; customer=dl.slice(0,dateM.index).trim(); }
      else customer=dl.replace(callNumber,'').trim();
      // Long customer names sometimes wrap onto their own continuation line
      // (e.g. "The Clatterbridge Cancer" / "Centre - Liverpool") — that line
      // has no Call Date/Type/Number values, just more customer-column text.
      const callDateX=findItemX(rows[custHeaderIdx].items,'call') ?? Infinity;
      let ci=custHeaderIdx+2, contLines=0;
      while(ci<rows.length && contLines<2 && rows[ci].items.length && rows[ci].items.every(it=>it.x<callDateX-10)){
        const items=rows[ci].items;
        if(leadingWordX(items,'address')!=null || leadingWordX(items,'department')!=null || leadingWordX(items,'main')!=null || leadingWordX(items,'site')!=null || leadingWordX(items,'fault')!=null || leadingWordX(items,'customer')!=null) break;
        customer=(customer+' '+texts[ci]).trim();
        ci++; contLines++;
      }
    }
    // Some jobsheets pack a stray right-hand notes column onto the same rows as
    // Department/Address (e.g. "Department Please report to porter cabin
    // outside"). Detecting these sections by their leftmost word only — and
    // clipping continuation lines to whatever x-boundary that row implies —
    // keeps that overflow text out of the extracted value.
    const deptHeaderRowIdx=rows.findIndex((r,idx)=>idx!==hdrAIdx && leadingWordX(r.items,'department')!=null);
    if(deptHeaderRowIdx!==-1){
      const hdrItems=rows[deptHeaderRowIdx].items;
      const deptX=Math.min(...hdrItems.map(it=>it.x));
      const rightItems=hdrItems.filter(it=>it.x>deptX+5).sort((a,b)=>a.x-b.x);
      const boundaryX=rightItems.length?rightItems[0].x:Infinity;
      const dlines=[];
      for(let i=deptHeaderRowIdx+1;i<rows.length;i++){
        const items=rows[i].items;
        if(!items.length || leadingWordX(items,'address')!=null || leadingWordX(items,'main')!=null || leadingWordX(items,'site')!=null || leadingWordX(items,'fault')!=null || leadingWordX(items,'customer')!=null) break;
        const own=items.filter(it=>it.x<boundaryX-10);
        if(own.length) dlines.push(own.map(it=>it.str).join(' '));
      }
      // v1.639: a line already ending in "," is not given a second one
      department=dlines.reduce((acc,l)=>!acc ? l : (/[,;\/-]\s*$/.test(acc) ? acc.replace(/\s+$/,'')+' '+l : acc+', '+l), '');
    }
    const addrHeaderIdx=rows.findIndex(r=>leadingWordX(r.items,'address')!=null);
    if(addrHeaderIdx!==-1){
      const hdrItems=rows[addrHeaderIdx].items;
      const addrX=Math.min(...hdrItems.map(it=>it.x));
      const rightItems=hdrItems.filter(it=>it.x>addrX+5).sort((a,b)=>a.x-b.x);
      const boundaryX=rightItems.length?rightItems[0].x:Infinity;
      const addrLines=[];
      for(let i=addrHeaderIdx+1;i<rows.length;i++){
        const items=rows[i].items;
        if(!items.length || leadingWordX(items,'main')!=null || leadingWordX(items,'site')!=null || leadingWordX(items,'fault')!=null || leadingWordX(items,'customer')!=null || leadingWordX(items,'department')!=null || findItemX(items,'details')!=null) break;
        const own=items.filter(it=>it.x<boundaryX-10);
        if(own.length) addrLines.push(own.map(it=>it.str).join(' '));
      }
      address=addrLines.join(', ');
    }
    const faultHeaderIdx=rows.findIndex(r=>findItemX(r.items,'fault')!=null && findItemX(r.items,'visit')!=null);
    if(faultHeaderIdx!==-1){
      let di=faultHeaderIdx+1;
      if(/^for$/i.test(texts[di]||'')) di++;
      const dl=texts[di]||'';
      const dates=[...dl.matchAll(/\d{2}\/\d{2}\/\d{4}/g)];
      if(dates.length) visitDate=dates[dates.length-1][0];
    }

    if(department) devices.forEach(d=>{ if(!d.location) d.location=department; });

    // Job reference numbers are consistently formatted like "ENQ123456"
    // regardless of jobsheet layout, so a direct search across the whole
    // document is more reliable than reading it out of a specific table
    // column — use it to fill in (or correct) whatever the per-row parsing
    // above found.
    const enqMatch=texts.join(' ').match(/\bENQ-?\d{4,}\b/i)
      || rows.map(r=>r.items.map(it=>it.str).join('')).join(' ').match(/\bENQ-?\d{4,}\b/i);
    if(enqMatch) callNumber=enqMatch[0].toUpperCase();

    return {devices:tidyDevices(devices),customer,callNumber,callDate,visitDate,address,department};
  }
  // A long serial in a narrow table cell wraps onto a second line. The tail
  // ("LC" under "761503260747PW-") arrives as its own row with no model, and
  // was previously turned into a phantom second unit with a stub serial.
  // Stitch those tails back onto the serial above them.
  function isContinuationFragment(prev, cur){
    if(!prev) return false;
    if(String(cur.model||'').trim() || String(cur.equipment||'').trim()) return false;
    var frag=String(cur.serial||'').trim();
    var prevSerial=String(prev.serial||'').trim();
    if(!frag || !prevSerial) return false;
    // The cell was split mid-code: the line above ends on a hyphen or slash.
    if(/[-\/]$/.test(prevSerial)) return true;
    // Or a very short letters-only tail sitting under a long code.
    if(frag.length<=4 && !/[0-9]/.test(frag) && prevSerial.length>=6) return true;
    return false;
  }

  function tidyDevices(devices){
    var out=[];
    for(var i=0;i<devices.length;i++){
      var d=devices[i], prev=out[out.length-1];
      if(!d.tbc && isContinuationFragment(prev,d)){
        prev.serial=String(prev.serial||'')+String(d.serial||'').trim();
        if(!prev.location && d.location) prev.location=d.location;
        continue;
      }
      // A row with no model, no equipment and only a stub serial is table
      // noise rather than a unit.
      var hasModel=String(d.model||'').trim() || String(d.equipment||'').trim();
      var serial=String(d.serial||'').trim();
      if(!hasModel && serial.length<5 && !d.tbc) continue;   // v1.630: a "TBC" row is a unit
      out.push(d);
    }
    return out;
  }

  function ddmmyyyyToIso(v){
    const m=String(v||'').match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
    if(!m) return '';
    return `${m[3]}-${m[2]}-${m[1]}`;
  }
  // ===================================================================
  // WORKSHEET ROUTING
  // ===================================================================
  // Two kinds of rule:
  //   match      — tested against the model + equipment + location text
  //   modelMatch — tested against the NORMALISED model code only
  //                (uppercased, punctuation and spaces stripped), so
  //                "RLDF 15-19", "rldf1519" and "RLDF1519" behave the same.
  //
  // Rules are tried in order and the first hit wins. Anything that matches
  // nothing asks the engineer once, then remembers the answer.
  var RULES = [
    // v1.640 (Radek): every model starting "IBB" takes the IBB worksheet —
    // first, so "IBB-RDBB2320MD" no longer falls into the MD (Medical) rule.
    // Also forced in suggestSheet, so a remembered choice cannot override it.
    { modelMatch: /^IBB/,                          sheet: 'ibb' },

    // Named kit — unambiguous from the description itself.
    { match: /barkey|plasmatherm|plasma\s*therm/i, sheet: 'barkey' },
    { match: /cloud\s*temp|cloudtemp/i,            sheet: 'cloud_temp' },
    { match: /thermo\s*max|monitor\s*max/i,        sheet: 'monitoring' },

    // LPTU0008 is a Barkey. Tolerant of how many leading zeros get typed.
    { modelMatch: /^LPTU0*8(?![0-9])/,             sheet: 'barkey' },

    // Anything whose model code ends in MD is a medical device.
    // Checked BEFORE the 19/24 rule: a code ending "MD" cannot also end in
    // "19"/"24", so the two can never both fire, but the order makes that
    // explicit rather than accidental.
    { modelMatch: /MD$/,                           sheet: 'smd' },

    // v1.603 (Radek, from the routing export of 2 Oct 2026 — RPFG21043 and
    // RPFG44043 chosen 22 times, never corrected): every RPFG… model takes
    // the standard non-medical form. Checked AFTER the MD rule, so an
    // "RPFG…MD" code still goes to Medical, and BEFORE the 19/24 rule, so the
    // family stays together whatever digits the code ends in.
    { modelMatch: /^RPFG/,                         sheet: 'snmd' },

    // v1.614 (Radek, routing export of 5 Nov 2026 — chosen on site, never
    // corrected): CMPVC12 (3×), RPDF0012F (7×) and RPDF0019F (2×) take the
    // standard non-medical form. Exact model codes only — not the whole
    // RPDF family — until that is confirmed. RLDG0524 was already covered
    // by the 19/24 rule below and agreed with it.
    { modelMatch: /^(?:CMPVC12|RPDF0012F|RPDF0019F)$/, sheet: 'snmd' },

    // The 19 range and the 24 range: 0119, 0219, 0519, 1019, 1519 and the
    // matching 24s. Anchored to the end of the model code.
    { modelMatch: /(?:19|24)$/,                    sheet: 'ws19_24' },

    // The 10 range — FO110, FO210, FO310 and anything else ending in 10 —
    // takes the standard non-medical form. Checked after the MD rule, so an
    // "…10MD" code still goes to Medical.
    // NOTE: this also catches RLDG1010 (the model on ENQ139969). Confirm that
    // is right, or tell me to narrow this to the FO family only.
    { modelMatch: /10$/,                           sheet: 'snmd' }
  ];

  var SHEETS = {
    barkey:      { id:'barkey',      name:'Barkey',                 href:'barkey_calibration_form.html',        offsets:'dostmann' },
    smd:         { id:'smd',         name:'Standard Medical',       href:'calibration_worksheet_SMD.html',      offsets:'dostmann' },
    nsmd:        { id:'nsmd',        name:'Non-Standard Medical',   href:'calibration_worksheet_NSMD.html',     offsets:'dostmann' },
    ibb:         { id:'ibb',         name:'IBB / Blood Bank',       href:'calibration_worksheet_IBB.html',      offsets:'dostmann' },
    snmd:        { id:'snmd',        name:'Standard Non-Medical',   href:'calibration_worksheet_SNMD.html',     offsets:'fluke_comark' },
    ws19_24:     { id:'ws19_24',     name:'19/24 Range',            href:'calibration_worksheet_19_24.html',    offsets:'fluke_comark' },
    cloud_temp:  { id:'cloud_temp',  name:'Cloud Temp',             href:'cloud_temp.html',                     offsets:'fluke_comark' },
    monitoring:  { id:'monitoring',  name:'Monitoring Systems',     href:'monitoring_systems.html',             offsets:'fluke_comark' }
  };

  // Full normalised model code, used by the modelMatch rules.
  function normalisedModel(model) {
    return String(model || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  }

  // Model codes are normalised so that "RLDF 1010A", "rldf-1010a" and
  // "RLDF1010A" all learn and match as the same thing.
  function modelKey(model) {
    return normalisedModel(model).slice(0, 12);
  }

  function readJson(key, fallback) {
    try {
      var txt = global.localStorage.getItem(key);
      return txt ? JSON.parse(txt) : fallback;
    } catch (e) { return fallback; }
  }
  function writeJson(key, value) {
    try {
      if (value === null) global.localStorage.removeItem(key);
      else global.localStorage.setItem(key, JSON.stringify(value));
      return true;
    } catch (e) { return false; }
  }

  function routes() { return readJson(KEY_ROUTES, {}) || {}; }

  // Records were plain strings ("modelKey": "smd") in v1.3. Read both shapes.
  function routeRecord(value) {
    if (!value) return null;
    if (typeof value === 'string') return { sheet: value };
    return value;
  }

  // Remember that this model goes to this worksheet, so the next jobsheet
  // with the same kit routes itself without being asked.
  //
  // `suggested` is what the app had proposed before the engineer chose. When
  // the two differ, that disagreement is the single most useful thing in the
  // export — it says a built-in rule is wrong or missing.
  function learnRoute(model, sheetId, suggested) {
    var k = modelKey(model);
    if (!k || !SHEETS[sheetId]) return;
    var r = routes();
    var prev = routeRecord(r[k]) || {};
    var rec = {
      sheet: sheetId,
      model: String(model || ''),
      uses: (prev.uses || 0) + 1,
      updated: new Date().toISOString()
    };
    if (suggested && suggested !== sheetId) rec.correctedFrom = suggested;
    else if (prev.correctedFrom && prev.sheet === sheetId) rec.correctedFrom = prev.correctedFrom;
    r[k] = rec;
    writeJson(KEY_ROUTES, r);
    announce();
  }
  function forgetRoutes() { writeJson(KEY_ROUTES, null); announce(); }

  function routeCount() { return Object.keys(routes()).length; }

  // A shareable summary of everything the app has learned, so it can be sent
  // back and folded into the built-in RULES above. Contains equipment model
  // codes and routing choices only — no customer, site or job information.
  function exportRoutes() {
    var r = routes();
    var keys = Object.keys(r).sort();
    var learned = keys.map(function (k) {
      var rec = routeRecord(r[k]) || {};
      var device = { model: rec.model || k };
      var s = suggestFromRules(device);
      return {
        key: k,
        model: rec.model || '',
        chosen: rec.sheet,
        uses: rec.uses || 1,
        updated: rec.updated || '',
        // What the built-in rules would say today. 'agrees:false' entries are
        // the ones worth acting on.
        ruleWouldSay: s.sheet || null,
        agrees: !s.sheet ? null : s.sheet === rec.sheet,
        correctedFrom: rec.correctedFrom || null
      };
    });
    return {
      kind: 'labcal-routing-feedback',
      version: 1,
      exportedAt: new Date().toISOString(),
      totals: {
        learned: learned.length,
        notCoveredByRules: learned.filter(function (e) { return e.ruleWouldSay === null; }).length,
        disagreeWithRules: learned.filter(function (e) { return e.agrees === false; }).length
      },
      routes: learned
    };
  }

  // Built-in rules only, ignoring anything learned.
  function suggestFromRules(device) {
    var hay = [device.model, device.equipment, device.location].filter(Boolean).join(' ');
    var code = normalisedModel(device.model);
    for (var i = 0; i < RULES.length; i++) {
      var rule = RULES[i];
      if (rule.match && rule.match.test(hay)) return { sheet: rule.sheet, why: 'rule' };
      if (rule.modelMatch && code && rule.modelMatch.test(code)) return { sheet: rule.sheet, why: 'rule' };
    }
    return { sheet: '', why: '' };
  }

  // Returns { sheet, why } — `why` is 'learned', 'rule' or '' (unknown).
  // What you have chosen before beats a built-in rule, so a correction sticks.
  function suggestSheet(device) {
    // v1.640: IBB models always go to the IBB worksheet, whatever was chosen before.
    if (/^IBB/.test(normalisedModel(device.model))) return { sheet: 'ibb', why: 'rule' };
    var learned = routeRecord(routes()[modelKey(device.model)]);
    if (learned && SHEETS[learned.sheet]) return { sheet: learned.sheet, why: 'learned' };
    return suggestFromRules(device);
  }

  // ===================================================================
  // THE DAY'S WORKLIST
  // ===================================================================
  // ===================================================================
  // PROGRESS THAT SURVIVES ACROSS DAYS
  // ===================================================================
  // A job can run over several days. Reloading the same jobsheet tomorrow
  // must not wipe out yesterday's ticks, so what has been certified is kept
  // against the JOB (not against the loaded worklist) and merged back in
  // whenever that jobsheet is loaded again.
  function progressStore() { return readJson(KEY_PROGRESS, {}) || {}; }

  // Every unit gets a permanent id the moment it joins a job. Certificates are
  // filed against this, not against the serial — a serial can be corrected, a
  // certificate number can repeat (S 00000 on a verification sheet), and a job
  // reference can be mistyped. The id never changes, so the link never breaks.
  function newUid() {
    return 'u' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  }

  function serialKey(serial) {
    return String(serial || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  }

  function progressFor(jobRef) {
    var all = progressStore();
    return all[String(jobRef || '')] || {};
  }

  // A unit that is not on site, or that the customer does not want done, is
  // marked not required rather than left looking outstanding forever. It is
  // recorded against the job so it survives reloading the jobsheet.
  function setNotRequired(jobRef, serial, on, reason) {
    var k = serialKey(serial);
    if (!k) return;
    var all = progressStore();
    var job = all[String(jobRef || '')] || {};
    var prev = job[k] || {};
    if (on) {
      job[k] = {
        done: prev.done || false,
        doneAt: prev.doneAt || '',
        certRef: prev.certRef || '',
        detail: prev.detail || '',
        notRequired: true,
        notRequiredAt: new Date().toISOString(),
        reason: reason || ''
      };
    } else if (prev.notRequired) {
      if (prev.done) {
        job[k] = { done: true, doneAt: prev.doneAt, certRef: prev.certRef, detail: prev.detail || '' };
      } else {
        delete job[k];
      }
    }
    all[String(jobRef || '')] = job;
    writeJson(KEY_PROGRESS, all);
    applyProgressToCurrent();
    announce();
  }

  // ---- units added on site ------------------------------------------------
  function extraStore() { return readJson(KEY_EXTRA, {}) || {}; }
  function extrasFor(jobRef) { return extraStore()[String(jobRef || '')] || []; }

  function addDevice(device) {
    var js = current();
    if (!js) return null;
    var entry = {
      uid: newUid(),
      model: String(device.model || '').trim(),
      equipment: '',
      serial: String(device.serial || '').trim(),
      location: String(device.location || '').trim(),
      addedManually: true,
      addedAt: new Date().toISOString()
    };
    if (!entry.model && !entry.serial) return null;

    var all = extraStore();
    var list = all[String(js.callNumber || '')] || [];
    var dupe = list.some(function (x) { return serialKey(x.serial) === serialKey(entry.serial) && serialKey(entry.serial); });
    if (!dupe) { list.push(entry); all[String(js.callNumber || '')] = list; writeJson(KEY_EXTRA, all); }

    var s2 = suggestSheet(entry);
    js.devices.push({
      idx: js.devices.length, uid: entry.uid,
      model: entry.model, equipment: '', serial: entry.serial, location: entry.location,
      sheet: s2.sheet, sheetWhy: s2.why, suggested: s2.sheet,
      done: false, doneAt: '', certRef: '', addedManually: true
    });
    writeJson(KEY_CURRENT, js);
    saveActiveJob();
    announce();
    return entry;
  }

  // Corrections are remembered against the job, so re-uploading the same
  // (still wrong) jobsheet does not undo them or duplicate the unit.
  function fixesStore() { return readJson(KEY_FIXES, {}) || {}; }
  function fixesFor(jobRef) { return fixesStore()[String(jobRef || '')] || {}; }
  function recordFix(jobRef, originalSerial, patch) {
    var k = serialKey(originalSerial);
    if (!k) return;
    var all = fixesStore();
    var job = all[String(jobRef || '')] || {};
    var prev = job[k] || {};
    job[k] = {
      serial: patch.serial !== undefined ? patch.serial : prev.serial,
      model: patch.model !== undefined ? patch.model : prev.model,
      location: patch.location !== undefined ? patch.location : prev.location,
      at: new Date().toISOString()
    };
    all[String(jobRef || '')] = job;
    writeJson(KEY_FIXES, all);
  }

  // Jobsheets carry wrong serials often enough that they have to be
  // correctable on site. Changing a serial has to carry the unit's progress
  // with it, otherwise a corrected unit looks untouched again.
  function editDevice(idx, patch) {
    var js = current();
    if (!js || !js.devices[idx]) return null;
    var d = js.devices[idx];
    var oldSerial = d.serial;
    var newSerial = patch.serial === undefined ? d.serial : String(patch.serial).trim();
    var changedSerial = serialKey(newSerial) !== serialKey(oldSerial);
    // v1.560: serialKey ignores punctuation (so "17800903_2000184" and
    // "178009032000184" are recognised as the same unit), which made a
    // correction that only added/removed a "_", "-" or space look like "no
    // change" — the list silently kept the old spelling and reopening the
    // worksheet put it back. The spelling is now saved whenever the text
    // differs; progress only moves when the unit key itself changes.
    var retypedSerial = !changedSerial && String(newSerial) !== String(oldSerial || '').trim();

    var changed = [];
    if (patch.model !== undefined && String(patch.model).trim() !== d.model) changed.push('model');
    if (patch.location !== undefined && String(patch.location).trim() !== d.location) changed.push('location');
    if (changedSerial || retypedSerial) changed.push('serial');

    if (patch.model !== undefined) d.model = String(patch.model).trim();
    if (patch.location !== undefined) d.location = String(patch.location).trim();

    if (changed.length) {
      d.edited = true;
      d.editedAt = new Date().toISOString();
      d.editedFields = (d.editedFields || []).concat(changed).filter(function (v, i, a) {
        return a.indexOf(v) === i;
      });
    }
    recordFix(js.callNumber, d.sheetSerial || oldSerial, {
      serial: newSerial, model: d.model, location: d.location
    });
    if (!d.sheetSerial) d.sheetSerial = oldSerial;   // as printed on the jobsheet

    if (changedSerial) {
      // move the progress record onto the corrected serial
      var all = progressStore();
      var job = all[String(js.callNumber || '')] || {};
      var oldKey = serialKey(oldSerial), newKey = serialKey(newSerial);
      if (oldKey && job[oldKey]) {
        if (newKey) job[newKey] = job[oldKey];
        delete job[oldKey];
        all[String(js.callNumber || '')] = job;
        writeJson(KEY_PROGRESS, all);
      }
      // and any part-finished worksheet saved against the old serial
      if (global.LabCalUnits && d.sheet && oldKey && newKey) {
        try {
          var snap = (global.LabCalUnits.peek || global.LabCalUnits.load)(d.sheet, js.callNumber, oldSerial);
          if (snap && snap.state) {
            // v1.605: the serial corrected ON THE WORKSHEET — the worksheet has
            // already saved its readings under the new serial, and they are
            // newer. Copying the old snapshot over them put the old readings
            // (and the old serial) back. Only copy when it is the newer one.
            var have = global.LabCalUnits.peek ? global.LabCalUnits.peek(d.sheet, js.callNumber, newSerial) : null;
            if (!have || String(have.savedAt || '') < String(snap.savedAt || '')) {
              global.LabCalUnits.save(d.sheet, js.callNumber, newSerial, snap.state, snap.meta || {});
            }
            global.LabCalUnits.remove(d.sheet, js.callNumber, oldSerial);
          }
        } catch (e) { /* the correction still stands */ }
      }
      // keep hand-added units findable under their new serial
      if (d.addedManually) {
        var ex = extraStore();
        var list = (ex[String(js.callNumber || '')] || []).map(function (x) {
          if (serialKey(x.serial) === oldKey) {
            return { uid: d.uid, model: d.model, equipment: '', serial: newSerial, location: d.location,
                     addedManually: true, addedAt: x.addedAt };
          }
          return x;
        });
        ex[String(js.callNumber || '')] = list;
        writeJson(KEY_EXTRA, ex);
      }
      // a certificate already issued carries the old serial — record that
      if (d.done && oldSerial) d.serialWas = oldSerial;
      d.serial = newSerial;
    } else if (retypedSerial) {
      // same unit, corrected spelling: the part-finished worksheet is stored
      // under the spelling (labcal_units keeps "_" and "-"), so move it too
      if (global.LabCalUnits && d.sheet) {
        try {
          var snap2 = (global.LabCalUnits.peek || global.LabCalUnits.load)(d.sheet, js.callNumber, oldSerial);
          if (snap2 && snap2.state && !global.LabCalUnits.has(d.sheet, js.callNumber, newSerial)) {
            global.LabCalUnits.save(d.sheet, js.callNumber, newSerial, snap2.state, snap2.meta || {});
            global.LabCalUnits.remove(d.sheet, js.callNumber, oldSerial);
          }
        } catch (e) { /* the correction still stands */ }
      }
      if (d.addedManually) {
        var ex2 = extraStore(), k2 = serialKey(oldSerial);
        ex2[String(js.callNumber || '')] = (ex2[String(js.callNumber || '')] || []).map(function (x) {
          if (serialKey(x.serial) === k2) { x.serial = newSerial; x.uid = d.uid; }
          return x;
        });
        writeJson(KEY_EXTRA, ex2);
      }
      if (d.done && oldSerial) d.serialWas = oldSerial;
      d.serial = newSerial;
    }

    // a corrected model may belong on a different worksheet
    if (patch.model !== undefined && !d.done) {
      var sug = suggestSheet(d);
      if (sug.sheet && sug.why !== 'learned') { d.sheet = sug.sheet; d.sheetWhy = sug.why; }
    }

    writeJson(KEY_CURRENT, js);
    saveActiveJob();
    announce();
    return d;
  }

  function removeDevice(idx) {
    var js = current();
    if (!js || !js.devices[idx]) return false;
    var d = js.devices[idx];
    if (!canRemove(d, js)) return false;   // hand-added, or (v1.616) back to the job sheet list
    if (!d.addedManually) {
      js.devices.splice(idx, 1);
      js.devices.forEach(function (x, i) { x.idx = i; });
      markDuplicates(js);
      writeJson(KEY_CURRENT, js);
      saveActiveJob();
      announce();
      return true;
    }
    var all = extraStore();
    var list = (all[String(js.callNumber || '')] || []).filter(function (x) {
      return serialKey(x.serial) !== serialKey(d.serial);
    });
    all[String(js.callNumber || '')] = list;
    writeJson(KEY_EXTRA, all);
    js.devices.splice(idx, 1);
    js.devices.forEach(function (x, i) { x.idx = i; });
    writeJson(KEY_CURRENT, js);
    saveActiveJob();
    announce();
    return true;
  }

  function recordProgress(jobRef, serial, info) {
    var k = serialKey(serial);
    if (!k) return;
    var all = progressStore();
    var job = all[String(jobRef || '')] || {};
    var prev = job[k] || {};
    job[k] = {
      done: true,
      doneAt: info && info.doneAt ? info.doneAt : (prev.doneAt || new Date().toISOString()),
      // v1.549: a Monitoring System result passes `detail` ("2 ch, 1 adj.")
      // and its own reference (Worksheet No, often empty) — that replaces
      // whatever was there, including the 1.545 "2 ch · in tol" stop-gap.
      certRef: (info && info.detail !== undefined) ? (info.certRef || '') : ((info && info.certRef) || prev.certRef || ''),
      detail: (info && info.detail) || prev.detail || ''
    };
    all[String(jobRef || '')] = job;
    writeJson(KEY_PROGRESS, all);
  }

  function clearProgress(jobRef) {
    var all = progressStore();
    delete all[String(jobRef || '')];
    writeJson(KEY_PROGRESS, all);
    announce();
  }

  // Certificates are the real evidence a unit was done. If the progress store
  // has been cleared but certificates for this job still exist, put the ticks
  // back from those.
  function reconcileFromCertificates(jobRef, certificates) {
    var changed = false;
    // v1.643: a VOIDED certificate (and the revisions it replaced) is not
    // evidence the unit was done — it must never tick the unit again
    var C = global.LabCalCerts;
    var live = (C && C.liveOnly) ? C.liveOnly(certificates || [])
      : (certificates || []).filter(function (c) { return !c.voidedAt; });
    live.forEach(function (c) {
      if ((c.jobRef || '') !== String(jobRef || '')) return;
      if (!c.serial) return;
      var existing = progressFor(jobRef)[serialKey(c.serial)];
      if (existing && existing.done) return;
      recordProgress(jobRef, c.serial, c.summaryShort
        ? { doneAt: c.savedAt, certRef: c.certRef || '', detail: c.summaryShort }
        : { doneAt: c.savedAt, certRef: c.certRef || '' });
      changed = true;
    });
    var js = current();
    if (js && String(js.callNumber || '') === String(jobRef || '')) {
      if (applyProgressToCurrent()) changed = true;
    }
    if (changed) announce();
    return changed;
  }

  // Fold the stored progress into the loaded worklist.
  // Jobs saved before unit ids existed get one now, once.
  function ensureUids() {
    var js = readJson(KEY_CURRENT, null);
    if (!js || !js.devices) return;
    var changed = false;
    js.devices.forEach(function (d) { if (!d.uid) { d.uid = newUid(); changed = true; } });
    if (changed) { writeJson(KEY_CURRENT, js); saveActiveJob(); }
  }

  // A jobsheet sometimes lists the same unit twice. Keep the first and cross
  // the rest off, so they do not sit there as work still to do and so that
  // certifying one does not look like certifying the other. An engineer who
  // decides the sheet was right can put one back, and that decision sticks.
  // How many of a repeated serial the engineer has confirmed are real units.
  // Two rows with the same serial are indistinguishable, so the decision is
  // recorded against the job and the serial, not against a row.
  function dupOkStore() { return readJson(KEY_DUPOK, {}) || {}; }
  function dupAllowance(jobRef, serial) {
    var job = dupOkStore()[String(jobRef || '')] || {};
    return job[serialKey(serial)] || 0;
  }
  function allowOneMoreDuplicate(jobRef, serial) {
    var all = dupOkStore();
    var job = all[String(jobRef || '')] || {};
    var k = serialKey(serial);
    if (!k) return;
    job[k] = (job[k] || 0) + 1;
    all[String(jobRef || '')] = job;
    writeJson(KEY_DUPOK, all);
  }

  // A jobsheet that lists the same unit twice used to leave a second row on
  // the worklist, crossed off as "not required". That reads as a job with an
  // extra unit that someone decided to skip, which is not what happened — the
  // jobsheet simply repeated itself, and the engineer still has to scroll past
  // it and wonder. An exact serial match is the same physical unit, so the two
  // rows are folded into one and the survivor carries a note saying the
  // jobsheet listed it twice.
  //
  // Nothing is lost by folding: progress, "not required" and certificates are
  // all stored against the serial, not against a row, so the surviving row
  // already carries every bit of state the copy would have shown. Two genuinely
  // different units that share a serial are still supported — the engineer says
  // so once (splitDuplicate) and the allowance below keeps them apart from then
  // on, exactly as before.
  function markDuplicates(js) {
    if (!js || !js.devices) return;
    var seen = {}, keeper = {}, allowed = {};
    js.devices.forEach(function (d) {
      // clear any previous automatic marking before working it out again
      if (d.duplicateOf) {
        d.duplicateOf = null;
        if (/^Duplicate of/.test(d.notRequiredReason || '')) {
          d.notRequired = false; d.notRequiredReason = '';
        }
      }
      d.duplicateMerged = false;
      d.duplicateCopies = 0;
    });
    js.devices.forEach(function (d) {
      var k = serialKey(d.serial);
      if (!k) return;                       // no serial: cannot tell them apart
      if (!seen[k]) {
        seen[k] = d.uid || true;
        keeper[k] = d;
        allowed[k] = dupAllowance(js.callNumber, d.serial);
        return;
      }
      if (allowed[k] > 0) { allowed[k]--; return; }   // confirmed as a real unit
      d.duplicateOf = seen[k];
      d.duplicateMerged = true;                       // folded away, not shown
      var first = keeper[k];
      if (first) {
        first.duplicateCopies = (first.duplicateCopies || 0) + 1;
        // Take anything the surviving row was missing from the copy — a
        // repeated row sometimes carries a location the first one lost.
        if (!first.location && d.location) first.location = d.location;
        if (!first.model && d.model) first.model = d.model;
        if (!first.equipment && d.equipment) first.equipment = d.equipment;
      }
    });
  }

  // "These really are two different units that happen to share a serial."
  // Called from the surviving row; hands one copy back and re-marks.
  function splitDuplicate(idx) {
    var js = current();
    if (!js || !js.devices[idx]) return false;
    var d = js.devices[idx];
    if (!d.duplicateCopies) return false;
    allowOneMoreDuplicate(js.callNumber, d.serial);
    markDuplicates(js);
    writeJson(KEY_CURRENT, js);
    saveActiveJob();
    announce();
    return true;
  }

  // Put a crossed-off duplicate back on the list, for good.
  function undoDuplicate(idx) {
    var js = current();
    if (!js || !js.devices[idx]) return false;
    var d = js.devices[idx];
    allowOneMoreDuplicate(js.callNumber, d.serial);
    d.duplicateOf = null;
    d.duplicateRestored = true;
    if (/^Duplicate of/.test(d.notRequiredReason || '')) {
      d.notRequired = false; d.notRequiredReason = '';
    }
    writeJson(KEY_CURRENT, js);
    saveActiveJob();
    announce();
    return true;
  }

  // v1.651: progress is kept by serial number. When two units on the job share
  // a serial ("Two units"), a void belongs only to the one whose worksheet was
  // voided — the other must not follow it into Voided.
  function voidForThis(js, d, p) {
    if (!p || !p.voidClosed) return p;
    var k = serialKey(d.serial);
    var twins = (js.devices || []).filter(function (x) { return !x.duplicateMerged && serialKey(x.serial) === k; }).length;
    if (twins < 2) return p;
    var mine = (d.voids || []).some(function (v) { return v.at === p.voidClosed.at; });
    return mine ? p : { done: p.done, doneAt: p.doneAt, certRef: p.certRef, detail: p.detail };
  }

  function applyProgressToCurrent() {
    ensureUids();
    var js = current();
    if (!js) return false;
    var prog = progressFor(js.callNumber);
    var changed = false;
    js.devices.forEach(function (d) {
      var p = prog[serialKey(d.serial)];
      if (!p) {
        // A duplicate is marked by the jobsheet itself, not by a progress
        // record, so it must not be cleared here.
        if (d.notRequired && !d.duplicateOf) { d.notRequired = false; d.notRequiredReason = ''; changed = true; }
        if (d.voidClosed) { delete d.voidClosed; changed = true; }
        return;
      }
      p = voidForThis(js, d, p);
      if (p.done && !d.done) {
        d.done = true;
        d.doneAt = p.doneAt || '';
        d.certRef = d.certRef || p.certRef || '';
        d.detail = d.detail || p.detail || '';
        d.carriedOver = true;   // certified before this worklist was loaded
        changed = true;
      }
      if (!!p.notRequired !== !!d.notRequired) {
        d.notRequired = !!p.notRequired;
        d.notRequiredReason = p.reason || '';
        changed = true;
      }
      // v1.651: voided, no calibration needed
      if (!!p.voidClosed !== !!d.voidClosed) {
        if (p.voidClosed) d.voidClosed = p.voidClosed; else delete d.voidClosed;
        changed = true;
      }
    });
    if (changed) { writeJson(KEY_CURRENT, js); saveActiveJob(); }
    return changed;
  }

  function todayIso() {
    var d = new Date();
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  }

  // ---- jobs -------------------------------------------------------------
  // More than one job can be open at once; each keeps its own unit list and
  // progress. A job is identified by its reference (the ENQ number), so
  // loading the same jobsheet again merges into the job already there rather
  // than starting a second copy of it.
  function jobsStore() { return readJson(KEY_JOBS, {}) || {}; }
  function jobKey(ref) { return String(ref || '').trim().toUpperCase() || 'NOJOB'; }

  // A job by its reference, whether or not it is the one currently open.
  function jobByRef(ref) {
    var all = jobsStore();
    return all[jobKey(ref)] || null;
  }

  function progressOf(job) {
    // v1.651: notRequired counts every unit that needs no calibration; voided =
    // how many of those are in Voided (a voided worksheet, no new one needed).
    if (!job || !job.devices) return { total: 0, done: 0, notRequired: 0, voided: 0, outstanding: 0 };
    // A row folded into its twin is not a unit — it must not be counted.
    var devices = job.devices.filter(function (d) { return !d.duplicateMerged; });
    var today = todayIso(), out = { total: devices.length, done: 0, today: 0, earlier: 0, started: 0, notRequired: 0, voided: 0, outstanding: 0 };
    devices.forEach(function (d) {
      if (d.notRequired && !d.done) { out.notRequired++; if (isVoidClosed(d)) out.voided++; return; }
      if (d.done) {
        out.done++;
        if (String(d.doneAt || '').slice(0, 10) === today) out.today++; else out.earlier++;
      } else if (isStarted(job.callNumber, d)) out.started++;
    });
    out.outstanding = out.total - out.done - out.notRequired;
    return out;
  }

  // v1.564: the calendar cards counted ticks from the job's saved copy only.
  // Ticks recorded in the progress store (the job page folds them in when the
  // job is opened) were missing there until then, so a bar could sit at 0 %.
  // Read-only copy with the progress store applied, as applyProgressToCurrent does.
  function withStoredProgress(job) {
    if (!job || !job.devices) return job;
    var prog = progressStore()[String(job.callNumber || '')] || {};
    var copy = JSON.parse(JSON.stringify(job));
    copy.devices.forEach(function (d) {
      var p = prog[serialKey(d.serial)];
      if (!p) return;
      p = voidForThis(copy, d, p);
      if (p.done && !d.done) { d.done = true; d.doneAt = p.doneAt || ''; }
      if (!!p.notRequired !== !!d.notRequired && !d.duplicateOf) d.notRequired = !!p.notRequired;
      if (p.voidClosed) d.voidClosed = p.voidClosed; else delete d.voidClosed;
    });
    return copy;
  }

  // Which days did work actually happen on this job? Opened, certified,
  // marked not required, or corrected — anything the engineer touched.
  function activeDaysOf(job) {
    var days = {};
    var add = function (iso) { if (iso) days[String(iso).slice(0, 10)] = true; };
    if (!job) return [];
    add(job.day);
    // v1.641: a job loaded for another day is not "worked on" the day it was loaded
    if (!job.plannedFor) { add(job.openedAt); add(job.loadedAt); }
    (job.devices || []).forEach(function (d) {
      add(d.doneAt); add(d.notRequiredAt); add(d.editedAt); add(d.addedAt);
    });
    // progress records carry dates for work done before this list was loaded
    var prog = (progressStore()[String(job.callNumber || '')]) || {};
    Object.keys(prog).forEach(function (k) {
      add(prog[k].doneAt); add(prog[k].notRequiredAt);
    });
    return Object.keys(days).sort();
  }

  // Jobs touched on a given day, newest first.
  function jobsActiveOn(day) {
    var all = jobsStore();
    return Object.keys(all).map(function (k) {
      var j = all[k];
      var days = activeDaysOf(j);
      if (days.indexOf(day) === -1) return null;
      var p = progressOf(withStoredProgress(j));   // v1.564: same ticks as the job page
      return {
        key: k, callNumber: j.callNumber || '', customer: j.customer || '',
        department: j.department || '', fileName: j.fileName || '',
        openedAt: j.openedAt || '', firstDay: days[0], lastDay: days[days.length - 1],
        multiDay: days.length > 1, days: days,
        total: p.total, done: p.done, notRequired: p.notRequired, voided: p.voided, outstanding: p.outstanding,
        started: p.started
      };
    }).filter(Boolean).sort(function (a, b) { return (b.openedAt || '') < (a.openedAt || '') ? -1 : 1; });
  }

  // v1.630 (Radek): a job that runs over several days (ENQ145764, 30 units,
  // 3 days) is ONE job — same reference, same units, same certificates
  // numbering, one job pack. On a new day nothing has been touched yet, so
  // the job was not on that day's list and had to be found in the calendar.
  // These are the jobs last worked on BEFORE `day` (within `maxDays`) that
  // still have units left — today's page offers them as "Carry on".
  function unfinishedBefore(day, maxDays) {
    day = day || todayIso();
    var all = jobsStore();
    var limit = new Date(day + 'T12:00:00'); limit.setDate(limit.getDate() - (maxDays || 30));
    var from = limit.getFullYear() + '-' + String(limit.getMonth() + 1).padStart(2, '0') + '-' + String(limit.getDate()).padStart(2, '0');
    return Object.keys(all).map(function (k) {
      var j = all[k];
      var days = activeDaysOf(j);
      if (!days.length || days.indexOf(day) !== -1) return null;      // already on this day's list
      var last = days.filter(function (d) { return d < day; }).pop();
      if (!last || last < from) return null;
      var p = progressOf(withStoredProgress(j));
      var left = p.outstanding;
      // units still waiting on the job sheet list count as work left too
      var pc = poolCounts(j);
      if (pc.hasSheet) left += pc.remaining;
      if (!left) return null;
      return {
        key: k, callNumber: j.callNumber || '', customer: j.customer || '',
        department: j.department || '', openedAt: j.openedAt || '',
        firstDay: days[0], lastDay: last, days: days,
        total: p.total, done: p.done, notRequired: p.notRequired, voided: p.voided, outstanding: p.outstanding,
        started: p.started, notAdded: pc.hasSheet ? pc.remaining : 0, left: left
      };
    }).filter(Boolean).sort(function (a, b) { return a.lastDay < b.lastDay ? 1 : -1; });
  }

  // v1.624 (Radek): calendar list — every job worked on in a month
  // (ym = 'YYYY-MM'), the most recent first. lastDay = the latest day in
  // that month the job was worked on; monthDays = its days in that month.
  function jobsInMonth(ym) {
    ym = String(ym || '').slice(0, 7);
    var all = jobsStore();
    return Object.keys(all).map(function (k) {
      var j = all[k];
      var days = activeDaysOf(j).filter(function (d) { return d.slice(0, 7) === ym; });
      if (!days.length) return null;
      var p = progressOf(withStoredProgress(j));
      return {
        key: k, callNumber: j.callNumber || '', customer: j.customer || '',
        department: j.department || '', address: j.address || '', fileName: j.fileName || '',
        openedAt: j.openedAt || '', monthDays: days, firstDay: days[0], lastDay: days[days.length - 1],
        total: p.total, done: p.done, notRequired: p.notRequired, voided: p.voided, outstanding: p.outstanding,
        started: p.started
      };
    }).filter(Boolean).sort(function (a, b) {
      if (a.lastDay !== b.lastDay) return a.lastDay < b.lastDay ? 1 : -1;
      return (a.openedAt || '') < (b.openedAt || '') ? 1 : -1;
    });
  }

  // v1.624 (Radek): "This job started at 07:00" — a planning aid only (Live
  // probes starts its time line there). Never printed on a certificate.
  // Stored with the job as { day, time }; it counts only on that day.
  function setStartTime(ref, time, day) {
    var key = jobKey(ref), all = jobsStore();
    if (!all[key]) return false;
    time = String(time || '').trim();
    var ok = /^([01]\d|2[0-3]):[0-5]\d$/.test(time);
    if (ok) all[key].startAt = { day: day || todayIso(), time: time };
    else delete all[key].startAt;
    writeJson(KEY_JOBS, all);
    var cur = readJson(KEY_CURRENT, null);
    if (cur && jobKey(cur.callNumber) === key) {
      if (ok) cur.startAt = all[key].startAt; else delete cur.startAt;
      writeJson(KEY_CURRENT, cur);
    }
    announce();
    return true;
  }
  function startTimeFor(ref, day) {
    var j = jobsStore()[jobKey(ref)];
    var s = j && j.startAt;
    if (!s || !s.time) return '';
    return s.day === (day || todayIso()) ? s.time : '';
  }

  // Every day any job was touched — for marking the calendar.
  function allActiveDays() {
    var all = jobsStore(), out = {};
    Object.keys(all).forEach(function (k) {
      activeDaysOf(all[k]).forEach(function (d) { out[d] = (out[d] || 0) + 1; });
    });
    return out;
  }

  function listJobs() {
    var all = jobsStore();
    return Object.keys(all).map(function (k) {
      var j = all[k];
      var devices = (j.devices || []).filter(function (d) { return !d.duplicateMerged; });
      var done = devices.filter(function (d) { return d.done; }).length;
      var skipped = devices.filter(function (d) { return d.notRequired && !d.done; }).length;
      return {
        key: k, callNumber: j.callNumber || '', customer: j.customer || '',
        day: j.day || '', openedAt: j.openedAt || '', fileName: j.fileName || '',
        total: devices.length, done: done, notRequired: skipped,
        outstanding: devices.length - done - skipped
      };
    }).sort(function (a, b) { return (b.openedAt || '') < (a.openedAt || '') ? -1 : 1; });
  }

  function activeKey() {
    try { return global.localStorage.getItem(KEY_ACTIVE) || ''; } catch (e) { return ''; }
  }
  function setActiveJob(key) {
    try { global.localStorage.setItem(KEY_ACTIVE, key || ''); } catch (e) {}
    var all = jobsStore();
    writeJson(KEY_CURRENT, all[key] || null);
    if (all[key]) applyProgressToCurrent();
    announce();
    return current();
  }
  function saveActiveJob() {
    var js = current();
    if (!js) return;
    var all = jobsStore();
    all[jobKey(js.callNumber)] = js;
    writeJson(KEY_JOBS, all);
    try { global.localStorage.setItem(KEY_ACTIVE, jobKey(js.callNumber)); } catch (e) {}
  }
  function deleteJob(key) {
    var all = jobsStore();
    delete all[key];
    writeJson(KEY_JOBS, all);
    if (activeKey() === key) {
      var next = Object.keys(all)[0] || '';
      setActiveJob(next);
    } else {
      announce();
    }
  }

  // ---- bin (v1.584, Radek) ------------------------------------------------
  // "Delete job" moves the job off the list into the bin, where it stays for
  // BIN_DAYS and can be restored. Its certificates are moved to the
  // certificate bin by the page (LabCalCerts.trash with binnedWith = id).
  //
  // v1.642 (Radek, 21 Nov 2026): the job's WORK goes into the bin with it.
  // Until 1.641 only the job's entry moved; its ticks, added units,
  // corrections and saved readings stayed in storage under the job number +
  // serial, so loading the same job sheet again (same ENQ, same serials)
  // picked all of it up again — the "fresh" job came back half done and the
  // certified units locked. Now binJob() takes that work out of storage and
  // keeps it in the bin entry (entry.data); restoreJob() puts it back.
  //  • the same ENQ added again starts with empty worksheets;
  //  • restoring while the same ENQ is on the list SWAPS them (Radek: option A):
  //    the job on the list goes to the bin with its own work, nothing is lost,
  //    and it can be swapped back the same way;
  //  • "Delete for good" (PIN, on the page) removes one bin entry now.
  // Old bin entries (made by 1.584–1.641, no entry.data) are fixed once by
  // migrateBin() — safe to run again, it only touches entries without data.
  var UNIT_PREFIX = 'labcal.unit.';
  var LIVE_PREFIXES = ['labcal.live.q.', 'labcal.live.res.', 'labcal.live.plan.'];
  var JOB_STORES = [KEY_PROGRESS, KEY_EXTRA, KEY_FIXES, KEY_DUPOK];
  function refKey(v) { return String(v || '').toUpperCase().replace(/[^A-Z0-9]/g, ''); }
  // which job a storage key belongs to ('' = none)
  function jobOfStorageKey(k) {
    if (k.indexOf(UNIT_PREFIX) === 0) {
      var parts = k.slice(UNIT_PREFIX.length).split('.');   // sheet . job . serial
      return parts.length >= 3 ? refKey(parts[1]) : '';
    }
    for (var i = 0; i < LIVE_PREFIXES.length; i++) {
      if (k.indexOf(LIVE_PREFIXES[i]) === 0) return refKey(k.slice(LIVE_PREFIXES[i].length).split('|')[0]);
    }
    return '';
  }
  // Everything in working storage that belongs to job `ref`.
  // → { stores: { <storeKey>: { <jobRef as stored>: value } }, keys: { <storage key>: raw text } }
  function collectJobData(ref) {
    var want = refKey(ref), out = { stores: {}, keys: {} };
    if (!want) return out;
    JOB_STORES.forEach(function (sk) {
      var all = readJson(sk, {}) || {};
      Object.keys(all).forEach(function (r) {
        if (refKey(r) !== want) return;
        (out.stores[sk] = out.stores[sk] || {})[r] = all[r];
      });
    });
    var s = null; try { s = global.localStorage; } catch (e) {}
    if (s) {
      for (var i = 0; i < s.length; i++) {
        var k = s.key(i);
        if (k && jobOfStorageKey(k) === want) { try { out.keys[k] = s.getItem(k); } catch (e) {} }
      }
    }
    return out;
  }
  function dataCounts(data) {
    var serials = {};
    Object.keys((data && data.keys) || {}).forEach(function (k) {
      if (k.indexOf(UNIT_PREFIX) !== 0) return;
      var parts = k.slice(UNIT_PREFIX.length).split('.');
      if (parts[2]) serials[refKey(parts[2])] = true;
    });
    var prog = 0;
    var ps = (data && data.stores && data.stores[KEY_PROGRESS]) || {};
    Object.keys(ps).forEach(function (r) {
      Object.keys(ps[r] || {}).forEach(function (sk) { if (ps[r][sk] && ps[r][sk].done) prog++; });
    });
    return { withReadings: Object.keys(serials).length, ticked: prog };
  }
  // Take the job's work out of working storage (only after the bin copy is written).
  function removeJobData(data) {
    if (!data) return;
    Object.keys(data.stores || {}).forEach(function (sk) {
      var all = readJson(sk, {}) || {};
      Object.keys(data.stores[sk]).forEach(function (r) { delete all[r]; });
      writeJson(sk, all);
    });
    var s = null; try { s = global.localStorage; } catch (e) {}
    if (s) Object.keys(data.keys || {}).forEach(function (k) { try { s.removeItem(k); } catch (e) {} });
  }
  // Put a bin entry's work back. Anything already there for the same unit
  // (should not happen: the swap bins it first) is kept if it is newer.
  // → number of items that were already there and kept
  function putJobData(data) {
    if (!data) return 0;
    var kept = 0;
    Object.keys(data.stores || {}).forEach(function (sk) {
      var all = readJson(sk, {}) || {};
      Object.keys(data.stores[sk]).forEach(function (r) {
        var v = data.stores[sk][r];
        if (all[r] === undefined) { all[r] = v; return; }
        if (Array.isArray(v) && Array.isArray(all[r])) {        // units added on site: add the missing ones
          var have = {}; all[r].forEach(function (x) { have[(x && x.uid) || JSON.stringify(x)] = true; });
          v.forEach(function (x) { if (!have[(x && x.uid) || JSON.stringify(x)]) all[r].push(x); else kept++; });
        } else if (v && typeof v === 'object') {                // per serial: the one already there wins
          Object.keys(v).forEach(function (sk2) { if (all[r][sk2] === undefined) all[r][sk2] = v[sk2]; else kept++; });
        }
      });
      if (!writeJson(sk, all)) throw new Error('Storage is full — the job\'s ticks could not be put back.');
    });
    var s = null; try { s = global.localStorage; } catch (e) {}
    if (s) Object.keys(data.keys || {}).forEach(function (k) {
      var now = null; try { now = s.getItem(k); } catch (e) {}
      if (now !== null) {
        var a = null, b = null; try { a = JSON.parse(now); b = JSON.parse(data.keys[k]); } catch (e) {}
        kept++;
        if (!(a && b && String(b.savedAt || '') > String(a.savedAt || ''))) return;
      }
      try { s.setItem(k, data.keys[k]); } catch (e) { throw new Error('Storage is full — saved readings could not be put back.'); }
    });
    return kept;
  }

  function binStore() {
    var b = readJson(KEY_BIN, []);
    return Array.isArray(b) ? b : [];
  }
  function binJob(key) {
    key = jobKey(key);
    var all = jobsStore();
    var cur = current();
    // the open job's freshest copy is the current one
    var job = (cur && jobKey(cur.callNumber) === key) ? cur : all[key];
    if (!job) return null;
    var data = collectJobData(job.callNumber || key);
    var entry = {
      id: 'bin' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      key: key, deletedAt: new Date().toISOString(), job: job, data: data
    };
    var bin = binStore();
    bin.unshift(entry);
    // never take a job (or its work) off the list unless its copy in the bin was written
    if (!writeJson(KEY_BIN, bin)) throw new Error('Storage is full — the job could not be moved to the bin, so it was left on the list.');
    removeJobData(data);
    delete all[key];
    writeJson(KEY_JOBS, all);
    if (activeKey() === key || (cur && jobKey(cur.callNumber) === key)) {
      try { global.localStorage.setItem(KEY_ACTIVE, ''); } catch (e) {}
      writeJson(KEY_CURRENT, null);
      writeJson(KEY_HANDOFF, null);
      try { setLink(null); } catch (e) {}
    }
    announce();
    return entry;
  }
  function binnedJobs() {
    var listed = jobsStore();
    return binStore().map(function (e) {
      var d = new Date(e.deletedAt); d.setDate(d.getDate() + BIN_DAYS);
      var devices = ((e.job && e.job.devices) || []).filter(function (x) { return !x.duplicateMerged; });
      var c = dataCounts(e.data);
      return {
        id: e.id, key: e.key, deletedAt: e.deletedAt,
        purgeOn: isNaN(d) ? '' : d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'),
        callNumber: (e.job && e.job.callNumber) || '', customer: (e.job && e.job.customer) || '',
        fileName: (e.job && e.job.fileName) || '', units: devices.length,
        done: devices.filter(function (x) { return x.done; }).length,
        withReadings: c.withReadings, hasData: !!e.data,
        migrateNote: e.migrateNote || '',
        onList: !!listed[e.key]
      };
    });
  }
  // → { ok:true, key, id, swapped? } or { ok:false, reason:'gone'|'exists'|'storage', message? }
  // opts.swap: the same job number is on the list → that job goes to the bin
  // first (with its work), then this one comes back. Its certificates are
  // the page's job (swapped.id is the bin id to file them under).
  function restoreJob(id, opts) {
    var bin = binStore();
    var e = null;
    bin.forEach(function (x) { if (x.id === id) e = x; });
    if (!e) return { ok: false, reason: 'gone' };
    var swapped = null;
    if (jobsStore()[e.key]) {
      if (!(opts && opts.swap)) return { ok: false, reason: 'exists', key: e.key };
      try { swapped = binJob(e.key); }
      catch (err) { return { ok: false, reason: 'storage', message: err && err.message ? err.message : String(err) }; }
    }
    try { putJobData(e.data); }
    catch (err) { return { ok: false, reason: 'storage', message: err && err.message ? err.message : String(err), swapped: swapped }; }
    var all = jobsStore();
    all[e.key] = e.job;
    if (!writeJson(KEY_JOBS, all)) return { ok: false, reason: 'storage', message: 'Storage is full — the job could not be put back on the list.', swapped: swapped };
    bin = binStore().filter(function (x) { return x.id !== id; });
    writeJson(KEY_BIN, bin);
    announce();
    return { ok: true, key: e.key, id: e.id, swapped: swapped };
  }
  // v1.642: "Delete for good" — one bin entry now (the page asks for the PIN).
  // Its certificates stay in the certificate bin (their own 30 days).
  function purgeBinEntry(id) {
    var bin = binStore();
    var keep = bin.filter(function (e) { return e.id !== id; });
    if (keep.length === bin.length) return false;
    writeJson(KEY_BIN, keep);
    announce();
    return true;
  }
  // Remove bin entries older than BIN_DAYS. Returns how many went.
  function purgeBin() {
    var cut = new Date(Date.now() - BIN_DAYS * 24 * 3600 * 1000).toISOString();
    var bin = binStore();
    var keep = bin.filter(function (e) { return String(e.deletedAt || '') >= cut; });
    if (keep.length !== bin.length) writeJson(KEY_BIN, keep);
    return bin.length - keep.length;
  }
  // v1.642: bin entries made before 1.642 left their work in storage. Give it
  // to them now, where that is certain:
  //  • job number NOT on the list → the newest bin entry for that number takes
  //    the work (older entries of the same number get none — note 'older');
  //  • job number on the list again → the work stays with the job on the list
  //    (it may already be built on it) — note 'shared', nothing moved.
  // Entries that already have data are never touched, so this can run on every load.
  function migrateBin() {
    var bin = binStore();
    var todo = bin.filter(function (e) { return !e.data; });
    if (!todo.length) return { moved: 0, shared: 0, older: 0 };
    var listed = jobsStore(), out = { moved: 0, shared: 0, older: 0 }, taken = {};
    // newest first (the bin is kept newest first, but do not rely on it)
    todo.sort(function (a, b) { return String(a.deletedAt || '') < String(b.deletedAt || '') ? 1 : -1; });
    var moves = [];
    todo.forEach(function (e) {
      var ref = (e.job && e.job.callNumber) || e.key;
      if (listed[e.key]) { e.data = { stores: {}, keys: {} }; e.migrateNote = 'shared'; out.shared++; return; }
      if (taken[refKey(ref)]) { e.data = { stores: {}, keys: {} }; e.migrateNote = 'older'; out.older++; return; }
      taken[refKey(ref)] = true;
      e.data = collectJobData(ref);
      moves.push(e.data);
      out.moved++;
    });
    if (!writeJson(KEY_BIN, bin)) return { moved: 0, shared: 0, older: 0, error: 'storage' };
    moves.forEach(removeJobData);
    if (out.moved) announce();
    return out;
  }

  // A job created by hand, for work with no jobsheet.
  function createJob(info) {
    var ref = String((info && info.callNumber) || '').trim();
    var js = {
      openedAt: new Date().toISOString(),
      day: (info && info.day) || todayIso(),
      fileName: '',
      customer: String((info && info.customer) || '').trim(),
      callNumber: ref,
      callDate: '', visitDate: '', address: '', department: '',
      devices: [],
      manual: true
    };
    var all = jobsStore();
    if (all[jobKey(ref)]) return setActiveJob(jobKey(ref));   // already open
    all[jobKey(ref)] = js;
    writeJson(KEY_JOBS, all);
    writeJson(KEY_CURRENT, js);
    try { global.localStorage.setItem(KEY_ACTIVE, jobKey(ref)); } catch (e) {}
    announce();
    return current();
  }

  // ---- v1.616: the job sheet list (units on the PDF, added or not) --------
  // Each entry gets a stable id from its serial and how many times that serial
  // has appeared so far on the sheet ("ABC123#1", "ABC123#2"); rows with no
  // serial are "#NS1", "#NS2"… So loading the same sheet again gives the same
  // ids, and an entry already added is recognised.
  function sheetUnitsFrom(devices) {
    var seen = {}, blank = 0;
    return (devices || []).map(function (d) {
      var k = serialKey(d.serial), pid;
      if (k) { seen[k] = (seen[k] || 0) + 1; pid = k + '#' + seen[k]; }
      else { blank++; pid = '#NS' + blank; }
      return {
        pid: pid, model: d.model || '', equipment: d.equipment || '',
        serial: d.serial || '', location: d.location || '',
        sheetSerial: d.sheetSerial || '', corrected: !!d.corrected
      };
    });
  }

  // Serials that cannot be right as read from the PDF — shown "check serial".
  function doubtfulSerial(serial) {
    var k = serialKey(serial);
    if (!k) return 'no serial on the job sheet';
    if (global.LabCalGuard && global.LabCalGuard.isPlaceholderSerial && global.LabCalGuard.isPlaceholderSerial(serial)) return 'not a real serial';
    if (/^0+$/.test(k)) return 'not a real serial';
    if (k.length < 4) return 'very short serial';
    return '';
  }

  // The job sheet list of a job with, for each entry, whether it is on the job.
  // An entry is "added" when a unit carries its id, or (for units added by hand
  // or before v1.616) when the job already has as many units with that serial
  // as this entry's place on the sheet. A serial listed twice shows once
  // (the copy is folded, as on the worklist) unless the engineer said they
  // are two units.
  function poolOf(js) {
    if (!js || !js.sheetUnits) return [];
    var devs = js.devices || [];
    var pids = {}, count = {};
    devs.forEach(function (d) {
      if (d.pid) pids[d.pid] = true;
      var k = serialKey(d.serial);
      if (k) count[k] = (count[k] || 0) + 1;
    });
    var occ = {}, copies = {};
    js.sheetUnits.forEach(function (u) { var k = serialKey(u.serial); if (k) copies[k] = (copies[k] || 0) + 1; });
    return js.sheetUnits.map(function (u) {
      var k = serialKey(u.serial);
      var n = k ? (occ[k] = (occ[k] || 0) + 1) : 0;
      var added = !!pids[u.pid] || (k && (count[k] || 0) >= n);
      var hidden = k && n > 1 && dupAllowance(js.callNumber, u.serial) < n - 1;
      return {
        pid: u.pid, model: u.model, equipment: u.equipment, serial: u.serial,
        location: u.location, sheetSerial: u.sheetSerial, corrected: u.corrected,
        added: !!added, hidden: !!hidden, copies: k ? copies[k] : 1,
        doubt: doubtfulSerial(u.serial)
      };
    });
  }
  function sheetPool(ref) {
    var js = ref ? (jobKey((current() || {}).callNumber) === jobKey(ref) ? current() : jobByRef(ref)) : current();
    return poolOf(js);
  }
  function poolCounts(js) {
    var pool = poolOf(js).filter(function (u) { return !u.hidden; });
    var added = pool.filter(function (u) { return u.added; }).length;
    return { onSheet: pool.length, added: added, remaining: pool.length - added, hasSheet: !!(js && js.sheetUnits) };
  }

  // Add entries of the job sheet list to the open job.
  // items: [{ pid, location? }] — location only when the engineer changed it.
  // Entries already on the job are skipped (a second tap or a second window
  // can never add a unit twice). → { added:[devices], skipped:n, ok:bool }
  function addFromSheet(items) {
    var js = current();
    if (!js || !js.sheetUnits) return { added: [], skipped: 0, ok: false };
    var pool = poolOf(js), byPid = {};
    pool.forEach(function (u) { byPid[u.pid] = u; });
    var out = [], skipped = 0, seenNow = {};
    (items || []).forEach(function (it) {
      var u = byPid[it && it.pid];
      if (!u || u.added || seenNow[u.pid]) { skipped++; return; }
      seenNow[u.pid] = true;
      var loc = (it.location === undefined || it.location === null) ? u.location : String(it.location).trim();
      var d = {
        idx: js.devices.length, uid: newUid(), pid: u.pid,
        model: u.model, equipment: u.equipment, serial: u.serial, location: loc,
        done: false, doneAt: '', certRef: '',
        fromSheet: true, addedAt: new Date().toISOString()
      };
      if (u.sheetSerial) d.sheetSerial = u.sheetSerial;
      if (u.corrected) { d.corrected = true; d.edited = true; d.editedFields = ['corrected on site']; }
      var sug = suggestSheet(d);
      d.sheet = sug.sheet; d.sheetWhy = sug.why; d.suggested = sug.sheet;
      if (loc !== u.location) {
        // remembered like an Edit, so loading the sheet again keeps it
        recordFix(js.callNumber, u.sheetSerial || u.serial, { location: loc });
        js.sheetUnits.forEach(function (x) { if (x.pid === u.pid) x.location = loc; });
        d.edited = true; d.editedAt = d.addedAt;
        d.editedFields = (d.editedFields || []).concat(['location']);
      }
      js.devices.push(d);
      out.push(d);
    });
    if (!out.length) return { added: [], skipped: skipped, ok: true };
    markDuplicates(js);
    js.devices.forEach(function (x, i) { x.idx = i; });
    if (!writeJson(KEY_CURRENT, js)) return { added: [], skipped: skipped, ok: false, reason: 'storage' };
    saveActiveJob();
    // units certified earlier (e.g. from a worksheet's own PDF) get their tick
    applyProgressToCurrent();
    var saved = jobByRef(js.callNumber);
    var allThere = !!saved && out.every(function (d) {
      return (saved.devices || []).some(function (x) { return x.uid === d.uid; });
    });
    announce();
    return { added: out, skipped: skipped, ok: allThere, reason: allThere ? '' : 'storage' };
  }

  // Can this unit be taken off the job? Never once it is certified. A unit
  // from the job sheet goes back to the job sheet list; one added by hand
  // is removed (as before).
  function canRemove(d, js) {
    js = js || current();
    if (!d || d.done) return false;
    // v1.651: a voided worksheet belongs to this unit — taking the unit off the
    // job would leave that record without its unit. "Not required" settles it.
    if (d.voidClosed || (d.voids && d.voids.length)) return false;
    if (d.addedManually) return true;
    if (!js || !js.sheetUnits) return false;
    if (d.fromSheet || d.pid) return true;
    var k = serialKey(d.serial);
    return !!k && js.sheetUnits.some(function (u) { return serialKey(u.serial) === k; });
  }

  function current() {
    var js = readJson(KEY_CURRENT, null);
    if (!js || !js.devices) return null;
    return js;
  }

  // Store a freshly parsed sheet as today's worklist.
  // v1.616 (Radek): opts.pick — the units on the sheet are NOT all put on the
  // job. They are kept with the job as its "job sheet list" (js.sheetUnits)
  // and the engineer picks which ones to add (Select units window). Two
  // engineers on one job each add only the units they are doing. Without
  // opts.pick everything is added, as before (tests, older callers).
  // v1.641 (Radek): opts.day — the day picked on the calendar. The job is put
  // on that day (js.day); when it is not today it is marked js.plannedFor so the
  // calendar shows it only there (not also on the day it was loaded) and the
  // job page warns. Certificates are NOT affected: they are always dated the
  // day the unit is really calibrated.
  function setCurrent(parsed, fileName, opts) {
    var pick = !!(opts && opts.pick);
    var forDay = (opts && /^\d{4}-\d{2}-\d{2}$/.test(String(opts.day || ''))) ? String(opts.day) : todayIso();
    var js = {
      loadedAt: new Date().toISOString(),
      openedAt: new Date().toISOString(),
      day: forDay,
      fileName: fileName || '',
      customer: parsed.customer || '',
      callNumber: parsed.callNumber || '',
      callDate: parsed.callDate || '',
      visitDate: parsed.visitDate || '',
      address: parsed.address || '',
      department: parsed.department || '',
      plannedFor: forDay !== todayIso() ? forDay : undefined,
      devices: (parsed.devices || []).map(function (d, i) {
        var s = suggestSheet(d);
        return {
          idx: i,
          model: d.model || '',
          equipment: d.equipment || '',
          serial: d.serial || '',
          location: d.location || '',
          sheet: s.sheet,
          sheetWhy: s.why,
          suggested: s.sheet,
          uid: newUid(),
          done: false,
          doneAt: '',
          certRef: '',
          // v1.630: how this serial was read before the Zone / Floor column
          // was understood ("18800899_2001141 Zone 1 / 4th") — only to find
          // the unit and its corrections stored that way. Removed below.
          _legacy: d.zone ? serialKey(String(d.serial || '') + ' ' + d.zone) : ''
        };
      })
    };
    // Apply any corrections made on site to the sheet's own data first, so a
    // re-uploaded sheet with the same typo lines up with the unit already on
    // the list rather than arriving as a duplicate.
    var fixes = fixesFor(js.callNumber);
    js.devices.forEach(function (d) {
      var f = fixes[serialKey(d.serial)] || (d._legacy && fixes[d._legacy]);
      if (!f) return;
      d.sheetSerial = d.serial;
      if (f.serial) d.serial = f.serial;
      if (f.model) d.model = f.model;
      if (f.location) d.location = f.location;
      d.corrected = true;
      d.edited = true;
      d.editedAt = f.at || '';
      d.editedFields = ['corrected on site'];
    });

    // v1.616: the whole sheet (corrections applied) is kept with the job, so
    // units not added yet can be added later without loading the PDF again.
    js.sheetUnits = sheetUnitsFrom(js.devices);
    if (pick) js.pickMode = true;

    // Loading the same jobsheet again (day two of the same job) merges into
    // the job already open rather than replacing it: units already on the
    // list keep their state, and anything new on the sheet is appended
    // (v1.616 pick mode: NOT appended — it waits in the job sheet list).
    var existing = jobsStore()[jobKey(js.callNumber)];
    if (existing && existing.pickMode) js.pickMode = true;
    if (existing && existing.devices) {
      var bySerial = {};
      existing.devices.forEach(function (d) {
        var k = serialKey(d.serial);
        if (k) bySerial[k] = d;
      });
      js.devices = js.devices.map(function (d, di) {
        var k = serialKey(d.serial);
        var was = k && bySerial[k];
        // v1.630: a unit put on the job by v1.629 with the zone glued to its
        // serial. It stays exactly as the engineer left it (its readings,
        // tick and certificate are filed under that serial; the serial can
        // be corrected on the worksheet) — it is only tied to its row of the
        // job sheet list, so that row is not offered a second time.
        var legacyHit = false;
        if (!was && d._legacy && bySerial[d._legacy]) {
          k = d._legacy; was = bySerial[k]; legacyHit = true;
          d.serial = was.serial;
        }
        if (!was) return js.pickMode ? null : d;   // v1.616: not added yet → stays in the job sheet list
        delete bySerial[k];
        if (was.pid) d.pid = was.pid;
        if (legacyHit && js.sheetUnits[di]) d.pid = js.sheetUnits[di].pid;
        if (was.fromSheet) { d.fromSheet = true; d.addedAt = was.addedAt; }
        // keep everything the engineer has decided about this unit
        d.uid = was.uid || d.uid;      // the unit keeps the id it already had
        d.sheet = was.sheet || d.sheet;
        d.sheetWhy = was.sheetWhy || d.sheetWhy;
        d.done = was.done; d.doneAt = was.doneAt; d.certRef = was.certRef; d.detail = was.detail || '';
        d.notRequired = was.notRequired; d.notRequiredReason = was.notRequiredReason;
        d.carriedOver = was.carriedOver;
        if (was.voids) d.voids = was.voids;                  // v1.651: the unit's void history
        if (was.voidClosed) d.voidClosed = was.voidClosed;
        d.duplicateRestored = d.duplicateRestored || was.duplicateRestored;
        d.edited = d.edited || was.edited;
        d.editedAt = d.editedAt || was.editedAt;
        d.editedFields = d.editedFields || was.editedFields;
        d.sheetSerial = d.sheetSerial || was.sheetSerial;
        return d;
      });
      js.devices = js.devices.filter(Boolean);
      // units that were on the job but not on this sheet (added on site, or
      // dropped from a revised sheet) stay on the list
      Object.keys(bySerial).forEach(function (k) { js.devices.push(bySerial[k]); });
      // v1.616: units with no serial cannot be matched by serial — keep them too
      if (js.pickMode) existing.devices.forEach(function (d) { if (!serialKey(d.serial)) js.devices.push(d); });
      js.devices.forEach(function (d, i) { d.idx = i; });
      js.openedAt = existing.openedAt || js.openedAt;
      // v1.641: reloading the sheet without a picked day keeps the job's planned day
      if (!(opts && opts.day) && existing.plannedFor) { js.day = existing.day || existing.plannedFor; js.plannedFor = existing.plannedFor; }
      if (existing.startAt) js.startAt = existing.startAt;   // v1.624: job start time survives a reload of the sheet
    } else if (js.pickMode) {
      js.devices = [];          // v1.616: a new job starts empty — the engineer picks
    }

    // Units added by hand on an earlier visit belong to this job too, so put
    // them back when the jobsheet is loaded again.
    extrasFor(js.callNumber).forEach(function (x) {
      var already = js.devices.some(function (d) {
        return serialKey(d.serial) && serialKey(d.serial) === serialKey(x.serial);
      });
      if (already) return;
      var sx = suggestSheet(x);
      js.devices.push({
        idx: js.devices.length, uid: x.uid || newUid(),
        model: x.model, equipment: '', serial: x.serial, location: x.location,
        sheet: sx.sheet, sheetWhy: sx.why, suggested: sx.sheet,
        done: false, doneAt: '', certRef: '', addedManually: true
      });
    });

    js.devices.forEach(function (d) { delete d._legacy; });   // v1.630: working value only

    markDuplicates(js);

    writeJson(KEY_CURRENT, js);
    // Same job, later day: bring yesterday's ticks back.
    applyProgressToCurrent();
    saveActiveJob();
    announce();
    return current();
  }

  // v1.641: job put on the wrong day by mistake — move the open job to today.
  function moveCurrentToToday() {
    var js = current(); if (!js) return null;
    js.day = todayIso();
    delete js.plannedFor;
    writeJson(KEY_CURRENT, js);
    saveActiveJob();
    announce();
    return js;
  }

  function clearCurrent() { writeJson(KEY_CURRENT, null); writeJson(KEY_HANDOFF, null); announce(); }

  function updateDevice(idx, patch) {
    var js = current(); if (!js || !js.devices[idx]) return null;
    Object.keys(patch || {}).forEach(function (k) { js.devices[idx][k] = patch[k]; });
    writeJson(KEY_CURRENT, js);
    saveActiveJob();                   // v1.559: a worksheet chosen for a unit survived only until another job was opened
    announce();
    return js;
  }

  // extra (optional): { detail } — a short result for sheets without a
  // certificate number (Monitoring System, v1.549).
  function markDone(serial, certRef, extra) {
    if (tabLocked()) return;
    // v1.559: act on THIS tab's job and unit (its link), not on whichever
    // job happens to be current — another tab may have opened a different one.
    var l = link();
    // v1.564: a worksheet not opened from the job list (unit typed in, or picked
    // from its own "Load Jobsheet PDF") has no link. It now passes its Job Ref,
    // so the tick lands on THAT job even when another job is open on the list —
    // before, the unit was looked for only in the open job and silently not ticked.
    var ref = (l && l.jobRef) ? l.jobRef : ((extra && extra.jobRef) ? String(extra.jobRef).trim() : '');
    if (ref && jobKey((current() || {}).callNumber) !== jobKey(ref) && jobsStore()[jobKey(ref)]) {
      return withJob(ref, function () { return markDone(serial, certRef, extra); });
    }
    var js = current(); if (!js) return;
    var hit = null;
    if (l && l.uid && jobKey(js.callNumber) === jobKey(l.jobRef)) {
      hit = js.devices.filter(function (d) { return d.uid === l.uid && !d.duplicateMerged; })[0] || null;
      // the link is to a different unit than the serial being certified — trust neither blindly
      if (hit && serialKey(hit.serial) !== serialKey(serial)) hit = null;
    }
    if (!hit) hit = js.devices.filter(function (d) {
      return d.serial && String(d.serial).trim() === String(serial || '').trim();
    })[0];
    if (!hit && js.sheetUnits) {
      // v1.616: certified, but not added yet — it is on this job's sheet, so
      // it joins the job (the tick must not be lost).
      var waiting = poolOf(js).filter(function (u) {
        return !u.added && !u.hidden && serialKey(u.serial) && serialKey(u.serial) === serialKey(serial);
      })[0];
      if (waiting) {
        var r = addFromSheet([{ pid: waiting.pid }]);
        js = current();
        hit = r.added[0] ? js.devices.filter(function (d) { return d.uid === r.added[0].uid; })[0] : null;
      }
    }
    if (!hit) return;
    // v1.631 (Radek, 17 Nov 2026): the job list follows the worksheet that
    // actually made the certificate. A unit routed to one form but certified on
    // another (wrong model from the office) kept pointing at the old form, so
    // "Open" went to the wrong worksheet and the readings' fingerprint below
    // was read from the wrong saved form.
    if (extra && extra.sheet && SHEETS[extra.sheet] && hit.sheet !== extra.sheet) {
      if (hit.sheet) hit.sheetWas = hit.sheet;
      hit.sheet = extra.sheet;
      hit.sheetWhy = 'chosen';
      var lk = link();
      if (lk && lk.uid && lk.uid === hit.uid) { lk.sheet = extra.sheet; setLink(lk); }
    }
    if (hit.voidClosed) { delete hit.voidClosed; hit.notRequired = false; hit.notRequiredReason = ''; }   // v1.651: calibrated after all
    hit.done = true;
    hit.doneAt = new Date().toISOString();
    // v1.617: this certificate is the current one — whatever made the old one
    // out of date is settled. Its readings' fingerprint is kept, so a later
    // change on the worksheet asks for a revised certificate again.
    delete hit.reissue;
    delete hit.reopen;                 // v1.638: the revised certificate is made — locked again
    if (hit.serialWas) {
      hit.serialsBefore = (hit.serialsBefore || []).concat([hit.serialWas]);
      delete hit.serialWas;
    }
    hit.certPrint = '';
    try {
      var U = global.LabCalUnits;
      var snapNow = (U && hit.sheet && U.fingerprint) ? (U.peek || U.load)(hit.sheet, js.callNumber, serial) : null;
      if (snapNow && snapNow.state) hit.certPrint = U.fingerprint(snapNow.state);
    } catch (e) { hit.certPrint = ''; }
    if (extra && extra.detail !== undefined) { hit.certRef = certRef || ''; hit.detail = extra.detail || ''; }
    else if (certRef) hit.certRef = certRef;
    writeJson(KEY_CURRENT, js);
    saveActiveJob();                   // v1.559: also into the job store, so switching jobs keeps it
    recordProgress(js.callNumber, serial, extra && extra.detail !== undefined
      ? { doneAt: hit.doneAt, certRef: certRef || '', detail: extra.detail || '' }
      : { doneAt: hit.doneAt, certRef: certRef });
    announce();
  }

  // ---- v1.617 (Radek, 6 Nov 2026): certified units are changed ONLY through
  // their worksheet, and any change there needs a revised certificate.
  // The worksheet reports every save of its form here (labcal_units saveForm).
  // A certified unit whose form no longer matches the certificate is marked
  // d.reissue; markDone (the revised certificate) clears it. A certificate
  // issued before its serial was corrected (d.serialWas, pre-v1.617) counts too.
  function needsReissue(d) {
    return !!(d && d.done && !d.notRequired && (d.reissue || d.serialWas));
  }
  function deviceForWorksheet(js, jobRef, serial) {
    if (!js) return null;
    var l = link();
    var live = (js.devices || []).filter(function (d) { return !d.duplicateMerged; });
    if (l && l.uid && jobKey(l.jobRef) === jobKey(js.callNumber)) {
      var byUid = live.filter(function (d) { return d.uid === l.uid; })[0];
      if (byUid) return byUid;
    }
    return live.filter(function (d) { return serialKey(d.serial) && serialKey(d.serial) === serialKey(serial); })[0] || null;
  }
  function noteWorksheetState(o) {
    o = o || {};
    if (tabLocked()) return null;
    var ref = String(o.jobRef || '').trim();
    var js = current();
    if (ref && (!js || jobKey(js.callNumber) !== jobKey(ref))) {
      var other = jobsStore()[jobKey(ref)];
      if (!other) return null;
      // most saves are for units not certified yet — do not swap jobs for those
      var od = deviceForWorksheet(other, ref, o.serial);
      if (!od || !od.done) return null;
      return withJob(ref, function () { return noteWorksheetState(o); });
    }
    var d = deviceForWorksheet(js, ref, o.serial);
    if (!d || !d.done || d.notRequired) return null;
    // v1.631: a save of a form this unit no longer uses (it was certified on,
    // or moved to, another worksheet) says nothing about its certificate
    if (o.sheet && d.sheet && o.sheet !== d.sheet) return { changed: needsReissue(d), certRef: d.certRef || '' };
    var against = d.certPrint || o.base || '';
    if (!against || !o.print) return { changed: needsReissue(d), certRef: d.certRef || '' };
    var changed = o.print !== against;
    var was = !!d.reissue;
    if (changed && !was) d.reissue = { at: new Date().toISOString(), certRef: d.certRef || '' };
    // back to exactly what the certificate shows — only provable with the
    // fingerprint taken when it was made
    if (!changed && was && d.certPrint) delete d.reissue;
    if (was !== !!d.reissue) {
      writeJson(KEY_CURRENT, js);
      saveActiveJob();
      announce();
    }
    return { changed: needsReissue(d), certRef: d.certRef || '' };
  }
  // ---- v1.638 (Radek, 20 Nov 2026): a certified unit is LOCKED --------------
  // Once its certificate is made, the unit's worksheet is read-only. The only
  // way to change it is Re-issue on the job list (PIN), which sets d.reopen;
  // the next certificate (markDone) clears it and the unit is locked again.
  // Units already waiting for a revised certificate (needsReissue — changed
  // before v1.638, or serial corrected) stay open so it can be issued.
  function isCertLocked(d) {
    return !!(d && d.done && !d.notRequired && !d.duplicateMerged && !d.reopen && !needsReissue(d));
  }
  // For a worksheet: the unit it is for, as the job list sees it.
  function certLockFor(jobRef, serial) {
    var ref = String(jobRef || '').trim();
    var l = link();
    if (!ref && l && l.jobRef) ref = l.jobRef;
    var job = ref ? (jobKey((current() || {}).callNumber) === jobKey(ref) ? current() : jobByRef(ref)) : current();
    var d = deviceForWorksheet(job, ref, serial || (l && l.serial) || '');
    if (!d) return null;
    return { locked: isCertLocked(d), done: !!d.done, reopened: !!d.reopen, certRef: d.certRef || '',
      jobRef: (job && job.callNumber) || ref, serial: d.serial || '', uid: d.uid || '', sheet: d.sheet || '' };
  }
  // Re-issue (after the PIN): open the certified unit for a revised certificate.
  function reopenUnit(jobRef, serial, uid) {
    var ref = String(jobRef || '').trim();
    if (ref && jobKey((current() || {}).callNumber) !== jobKey(ref) && jobsStore()[jobKey(ref)]) {
      return withJob(ref, function () { return reopenUnit(jobRef, serial, uid); });
    }
    var js = current(); if (!js) return false;
    var live = (js.devices || []).filter(function (d) { return !d.duplicateMerged; });
    var d = (uid ? live.filter(function (x) { return x.uid === uid; })[0] : null) ||
      live.filter(function (x) { return serialKey(x.serial) && serialKey(x.serial) === serialKey(serial); })[0];
    if (!d || !d.done) return false;
    d.reopen = { at: new Date().toISOString(), certRef: d.certRef || '' };
    writeJson(KEY_CURRENT, js);
    saveActiveJob();
    announce();
    return true;
  }

  // ---- v1.643 (Radek, 21 Nov 2026): VOID ------------------------------------
  // After its certificate is voided (calibration page, PIN + reason) the unit
  // goes back to TO DO: not done, not locked, no certificate. Its saved
  // readings stay (the engineer decides whether to clear them); the next
  // certificate gets a NEW number (labcal_certno.js). A short history of the
  // voids stays on the unit (d.voids) for the job page.
  // v1.651 (Radek, 15 Dec 2026): the WORKSHEET is voided, not the unit. After
  // the reason LabCal asks whether the unit still needs a calibration:
  //   info.needed !== false → back to TO DO, as before;
  //   info.needed === false → the unit goes to VOIDED: frozen, nothing left to
  //     do on it. d.voidClosed marks it. It is ALSO stored as notRequired, so
  //     every count of what is left, Live probes, Next unit, LabCal Office and
  //     a colleague's older LabCal treat it as settled without knowing the new
  //     mark. calibrateAgain() is the way back.
  // info: { certRef, reason, at, needed }  →  true when a unit was reset
  function liveUnit(js, serial, uid) {
    var live = ((js && js.devices) || []).filter(function (d) { return !d.duplicateMerged; });
    return (uid ? live.filter(function (x) { return x.uid === uid; })[0] : null) ||
      live.filter(function (x) { return serialKey(x.serial) && serialKey(x.serial) === serialKey(serial); })[0] || null;
  }
  // only when the voided certificate is the one the unit stands on (a voided
  // old revision, or another unit's certificate, changes nothing on the unit)
  function voidHits(d, certRef) { return !!d && (!certRef || !d.certRef || normCert(d.certRef) === normCert(certRef)); }
  // The unit a void of this worksheet would reset, or null. Looks only.
  function voidTarget(jobRef, serial, uid, certRef) {
    var ref = String(jobRef || '').trim(), js = current();
    if (ref && (!js || jobKey(js.callNumber) !== jobKey(ref))) js = jobByRef(ref);
    var d = liveUnit(js, serial, uid);
    return voidHits(d, certRef) ? d : null;
  }
  function isVoidClosed(d) { return !!(d && !d.done && d.voidClosed); }

  function voidUnit(jobRef, serial, uid, info) {
    info = info || {};
    var ref = String(jobRef || '').trim();
    if (ref && jobKey((current() || {}).callNumber) !== jobKey(ref)) {
      if (!jobsStore()[jobKey(ref)]) return false;
      return withJob(ref, function () { return voidUnit(jobRef, serial, uid, info); });
    }
    var js = current(); if (!js) return false;
    var d = liveUnit(js, serial, uid);
    if (!voidHits(d, info.certRef)) return false;
    var at = info.at || new Date().toISOString();
    var no = info.certRef || d.certRef || '';
    d.voids = (d.voids || []).concat([{ certRef: no, reason: info.reason || '', at: at }]);
    d.done = false;
    d.doneAt = '';
    d.certRef = '';
    d.detail = '';
    d.certPrint = '';
    delete d.reissue; delete d.reopen; delete d.carriedOver; delete d.voidClosed;
    var close = info.needed === false && !!serialKey(d.serial);
    if (close) {
      d.voidClosed = { certRef: no, reason: info.reason || '', at: at };
      d.notRequired = true;
      d.notRequiredReason = 'Voided' + (no ? ' ' + no : '') + (info.reason ? ' (' + info.reason + ')' : '') + ' - no calibration needed';
    }
    writeJson(KEY_CURRENT, js);
    saveActiveJob();
    // the progress record (keyed by serial) must not put the tick back
    var all = progressStore();
    var job = all[String(js.callNumber || '')] || {};
    [d.serial].concat(d.serialsBefore || []).forEach(function (sr) {
      var k = serialKey(sr);
      if (!k || !job[k]) return;
      if (job[k].notRequired) { job[k].done = false; job[k].doneAt = ''; job[k].certRef = ''; job[k].detail = ''; }
      else delete job[k];
    });
    if (close) job[serialKey(d.serial)] = { done: false, doneAt: '', certRef: '', detail: '', notRequired: true,
      notRequiredAt: at, reason: d.notRequiredReason, voidClosed: d.voidClosed };
    all[String(js.callNumber || '')] = job;
    writeJson(KEY_PROGRESS, all);
    announce();
    return true;
  }

  // v1.651: "Calibrate again" on a unit in Voided → back to TO DO. The voided
  // worksheet stays voided and its number held; the next one gets a new number.
  function calibrateAgain(jobRef, serial, uid) {
    var ref = String(jobRef || '').trim();
    if (ref && jobKey((current() || {}).callNumber) !== jobKey(ref)) {
      if (!jobsStore()[jobKey(ref)]) return false;
      return withJob(ref, function () { return calibrateAgain(jobRef, serial, uid); });
    }
    var js = current(), d = liveUnit(js, serial, uid);
    if (!isVoidClosed(d)) return false;
    delete d.voidClosed;
    d.notRequired = false;
    d.notRequiredReason = '';
    writeJson(KEY_CURRENT, js);
    saveActiveJob();
    var all = progressStore(), job = all[String(js.callNumber || '')] || {}, k = serialKey(d.serial);
    if (job[k] && job[k].voidClosed) { delete job[k]; all[String(js.callNumber || '')] = job; writeJson(KEY_PROGRESS, all); }
    announce();
    return true;
  }

  // v1.651: the saved readings of one unit on one job — on every worksheet form,
  // with the times / probes Live probes keeps for it.
  function readingKeys(jobRef, serial) {
    var out = { units: [], live: [] }, s = null, want = refKey(jobRef), sk = serialKey(serial);
    try { s = global.localStorage; } catch (e) {}
    if (!s || !want || !sk) return out;
    for (var i = 0; i < s.length; i++) {
      var k = s.key(i);
      if (!k || jobOfStorageKey(k) !== want) continue;
      if (k.indexOf(UNIT_PREFIX) === 0) {
        if (serialKey(k.slice(UNIT_PREFIX.length).split('.').slice(2).join('.')) === sk) out.units.push(k);
      } else if (serialKey(k.split('|').slice(1).join('|')) === sk) out.live.push(k);
    }
    return out;
  }
  function hasReadings(jobRef, serial) { return readingKeys(jobRef, serial).units.length > 0; }
  // "Start empty". Refused (false) while the unit's worksheet is open in another
  // tab: that tab would save the old readings straight back.
  function clearReadings(jobRef, serial) {
    try { if (global.LabCalTabLock && global.LabCalTabLock.holder(jobRef, serial)) return false; } catch (e) {}
    var r = readingKeys(jobRef, serial);
    try { r.units.concat(r.live).forEach(function (k) { global.localStorage.removeItem(k); }); } catch (e) { return false; }
    announce();
    return !hasReadings(jobRef, serial);
  }
  function normCert(v) { return String(v || '').toUpperCase().replace(/[^A-Z0-9]/g, ''); }

  // For a worksheet being opened: is its certified unit waiting for a revised certificate?
  function reissueFor(jobRef, serial) {
    var job = jobRef ? jobByRef(jobRef) : current();
    var d = deviceForWorksheet(job, jobRef, serial);
    return needsReissue(d) ? { changed: true, certRef: d.certRef || '' } : null;
  }

  // A unit counts as "started" when a worksheet snapshot exists for it but no
  // certificate has been produced — i.e. readings were entered and not
  // finished. Only available when the units module is loaded.
  function isStarted(jobRef, device) {
    if (!global.LabCalUnits || !device.sheet || !device.serial) return false;
    return global.LabCalUnits.has(device.sheet, jobRef, device.serial);
  }

  function progress() {
    var js = current();
    if (!js) return { total: 0, done: 0, today: 0, earlier: 0, started: 0 };
    var devices = js.devices.filter(function (d) { return !d.duplicateMerged; });
    var today = todayIso(), out = { total: devices.length, done: 0, today: 0, earlier: 0, started: 0, notRequired: 0, voided: 0, outstanding: 0 };
    devices.forEach(function (d) {
      if (d.notRequired && !d.done) { out.notRequired++; if (isVoidClosed(d)) out.voided++; return; }
      if (d.done) {
        out.done++;
        if (String(d.doneAt || '').slice(0, 10) === today) out.today++;
        else out.earlier++;
      } else if (isStarted(js.callNumber, d)) {
        out.started++;
      }
    });
    out.outstanding = out.total - out.done - out.notRequired;
    return out;
  }

  // ===================================================================
  // HANDOFF TO A WORKSHEET
  // ===================================================================
  // The calibration page writes one device here, then navigates. The
  // worksheet picks it up on load and clears it, so a later refresh of that
  // worksheet doesn't silently overwrite work in progress.
  // v1.631 (Radek, 17 Nov 2026): "Change worksheet" on a worksheet — the unit
  // carries on in another form (wrong model from the office). Only the job
  // list's choice of form changes here; the readings are moved by
  // labcal_switchsheet.js. The model's learned route is NOT changed: the
  // office's model may be what was wrong, not the rule.
  // o: { jobRef, serial, sheet }  →  the device, or null when not on a list
  function changeSheet(o) {
    o = o || {};
    if (tabLocked() || !SHEETS[o.sheet]) return null;
    var ref = String(o.jobRef || '').trim();
    var js = current();
    if (ref && (!js || jobKey(js.callNumber) !== jobKey(ref))) {
      if (!jobsStore()[jobKey(ref)]) return null;
      return withJob(ref, function () { return changeSheet(o); });
    }
    if (!js) return null;
    var d = deviceForWorksheet(js, ref, o.serial);
    if (!d) return null;
    if (d.sheet !== o.sheet) {
      if (d.sheet) d.sheetWas = d.sheet;
      d.sheet = o.sheet;
      d.sheetWhy = 'chosen';
      writeJson(KEY_CURRENT, js);
      saveActiveJob();
      announce();
    }
    return d;
  }

  function handoff(idx) {
    var js = current(); if (!js || !js.devices[idx]) return null;
    var d = js.devices[idx];
    var payload = {
      at: new Date().toISOString(),
      sheet: d.sheet,
      device: { model: d.model, equipment: d.equipment, serial: d.serial, location: d.location },
      jobsheet: {
        customer: js.customer, callNumber: js.callNumber, address: js.address,
        department: js.department, visitDate: js.visitDate
      }
    };
    writeJson(KEY_HANDOFF, payload);
    setLink({ jobRef: js.callNumber, serial: d.serial, uid: d.uid || '', sheet: d.sheet || '' });   // v1.564: + sheet (resume after reload)
    if (d.sheet) learnRoute(d.model, d.sheet, d.suggested);
    return payload;
  }

  // Hand a unit to its worksheet without going through the worklist — used
  // when reopening from the certificate list to amend a finished unit.
  function handoffUnit(payload) {
    var p = {
      at: new Date().toISOString(),
      sheet: payload.sheet,
      device: payload.device || {},
      jobsheet: payload.jobsheet || {}
    };
    writeJson(KEY_HANDOFF, p);
    setLink({ jobRef: (payload.jobsheet || {}).callNumber || '', serial: (payload.device || {}).serial || '', uid: payload.uid || '', sheet: payload.sheet || '' });   // v1.631: + uid (Change worksheet keeps the unit)
    return p;
  }

  // ---- the link between a worksheet and its unit --------------------------
  // A worksheet needs to know which unit on which job it is filling in, so a
  // serial corrected on the worksheet can be pushed back to the list. The
  // link is stored, not held in memory, so it survives the page reload that
  // happens when navigating between the two.
  //
  // v1.559: the link is kept PER TAB (sessionStorage). It used to be one
  // value shared by every tab, so with two units open in two tabs the
  // older tab read the newer tab's unit — and its certificate could be
  // filed against, and rename, the wrong unit. sessionStorage survives the
  // navigation from the job list to the worksheet in the same tab, and a
  // reload, but is never seen by another tab.
  function sessionStore() { try { return global.sessionStorage; } catch (e) { return null; } }
  var memLink = null;
  function setLink(l) {
    var s = sessionStore();
    if (!s) { memLink = l || null; return; }
    try {
      if (!l) s.removeItem(KEY_LINK); else s.setItem(KEY_LINK, JSON.stringify(l));
    } catch (e) { memLink = l || null; }
  }
  function link() {
    var s = sessionStore();
    if (!s) return memLink;
    try { var t = s.getItem(KEY_LINK); return t ? JSON.parse(t) : memLink; } catch (e) { return memLink; }
  }
  // The pre-v1.559 shared link cannot be trusted to belong to any one tab.
  try { global.localStorage.removeItem(KEY_LINK); } catch (e) {}

  // A worksheet tab locked by labcal_tablock.js (its unit is open in
  // another tab) must not touch the job list.
  function tabLocked() {
    try { return !!(global.LabCalTabLock && global.LabCalTabLock.isLocked()); } catch (e) { return false; }
  }

  // Run fn with job `ref` as the current job, then put the previously
  // current job back. v1.559: a worksheet in one tab marking its unit done
  // used to act on whatever job another tab had open — the tick was lost.
  function withJob(ref, fn) {
    var js = current();
    if (!ref || (js && jobKey(js.callNumber) === jobKey(ref))) return fn();
    var all = jobsStore();
    if (!all[jobKey(ref)]) return fn();
    var prevKey = activeKey();
    if (js) saveActiveJob();                      // keep the current job exactly as it is
    setActiveJob(jobKey(ref));
    try { return fn(); }
    finally {
      saveActiveJob();
      setActiveJob(prevKey);
    }
  }

  // Push what the worksheet now says back onto its unit. Returns the updated
  // device, or null if the worksheet is not linked to one.
  function syncFromWorksheet(patch) {
    var l = link();
    if (!l || !l.serial) return null;
    if (tabLocked()) return null;
    var js = current();
    if (!js || jobKey(js.callNumber) !== jobKey(l.jobRef)) {
      // v1.559: edit that job without leaving it open in place of the
      // job another tab (or the job list) is showing
      if (jobsStore()[jobKey(l.jobRef)]) return withJob(l.jobRef, function () { return syncFromWorksheet(patch); });
    }
    if (!js) return null;
    var idx = -1;
    js.devices.forEach(function (d, i) {
      if (idx === -1 && l.uid && d.uid === l.uid) idx = i;
    });
    if (idx === -1) {
      js.devices.forEach(function (d, i) {
        if (idx === -1 && serialKey(d.serial) === serialKey(l.serial)) idx = i;
      });
    }
    if (idx === -1) return null;
    var d = editDevice(idx, patch);
    if (d) setLink({ jobRef: l.jobRef, serial: d.serial, uid: d.uid || l.uid || '' });
    return d;
  }

  // Read AND clear — a handoff is consumed exactly once.
  function takeHandoff(expectedSheet) {
    var p = readJson(KEY_HANDOFF, null);
    if (!p) return null;
    // Opened a different worksheet than the one routed to? Leave it alone so
    // the intended worksheet still gets it.
    if (expectedSheet && p.sheet && p.sheet !== expectedSheet) return null;
    writeJson(KEY_HANDOFF, null);
    arrived = p;
    return p;
  }
  // v1.564: the iPad reloads a worksheet tab it had put to sleep (and a
  // pull-to-refresh does the same). The tab still knows its unit (the link is
  // kept per tab), but there is no hand-off any more, so the worksheet came
  // back EMPTY — and typing the job + serial into that empty form saved the
  // blank form over the unit's readings. Rebuild the hand-off from the link so
  // the worksheet reopens its unit exactly as from the job list.
  // Only for a RELOAD (or back/forward) of the same worksheet type. A worksheet
  // opened afresh (tools card, link) is not this tab's old unit: its link is
  // dropped, so a certificate made there can never be filed against that unit.
  function navigationType() {
    try { var e = global.performance.getEntriesByType('navigation')[0]; if (e && e.type) return e.type; } catch (err) {}
    try { var t = global.performance.navigation.type; return t === 1 ? 'reload' : t === 2 ? 'back_forward' : 'navigate'; } catch (err) {}
    return 'navigate';
  }
  function resumeFromLink(sheet) {
    var l = link();
    if (!l || !l.serial) return null;
    var how = navigationType();
    if (how !== 'reload' && how !== 'back_forward') {
      if (!readJson(KEY_HANDOFF, null)) setLink(null);
      return null;
    }
    if (!l.sheet || l.sheet !== sheet) return null;
    var job = jobByRef(l.jobRef), d = null;
    if (job && job.devices) {
      d = job.devices.filter(function (x) { return l.uid && x.uid === l.uid && !x.duplicateMerged; })[0] ||
          job.devices.filter(function (x) { return serialKey(x.serial) === serialKey(l.serial) && !x.duplicateMerged; })[0] || null;
    }
    return {
      at: new Date().toISOString(), sheet: sheet, resumed: true,
      device: d ? { model: d.model, equipment: d.equipment, serial: d.serial, location: d.location } : { serial: l.serial },
      jobsheet: job ? { customer: job.customer, callNumber: job.callNumber, address: job.address, department: job.department, visitDate: job.visitDate }
                    : { callNumber: l.jobRef }
    };
  }

  // Did this page arrive from the job list? (labcal_tablock.js: opening a
  // unit from the list takes it over from any older tab.)
  var arrived = null;
  function arrivedFromList() { return !!arrived; }

  function announce() {
    try { global.dispatchEvent(new CustomEvent(CHANGE_EVENT)); } catch (e) {}
  }

  function onChange(fn) {
    if (typeof fn !== 'function') return;
    global.addEventListener(CHANGE_EVENT, fn);
    var queued = false;
    global.addEventListener('storage', function (e) {
      if (!e || !e.key) return;
      if (e.key !== KEY_CURRENT && e.key !== KEY_ROUTES) return;
      if (queued) return;
      queued = true;
      global.setTimeout(function () { queued = false; try { fn(); } catch (err) {} }, 60);
    });
  }

  // ===================================================================
  // PUBLIC API
  // ===================================================================
  global.LabCalJobsheet = {
    SHEETS: SHEETS,
    CHANGE_EVENT: CHANGE_EVENT,
    // parsing
    pdfToRows: pdfToRows,
    parseRows: parseJobsheetRows,
    parseFile: async function (file) {
      if (!global.pdfjsLib) throw new Error('PDF library not available (no internet connection to load it)');
      var rows = await pdfToRows(file);
      var parsed = parseJobsheetRows(rows);
      if (!parsed.devices.length) {
        console.error('Jobsheet PDF parsing found no devices. Extracted lines:', rows.map(function (r) { return r.text; }));
        throw new Error('No equipment list found in this PDF. Open the browser console for the extracted text — share that if you need this fixed.');
      }
      return parsed;
    },
    // worklist
    current: current,
    setCurrent: setCurrent,
    clearCurrent: clearCurrent,
    listJobs: listJobs,
    activeDaysOf: activeDaysOf,
    jobsActiveOn: jobsActiveOn,
    unfinishedBefore: unfinishedBefore,
    jobsInMonth: jobsInMonth,
    setStartTime: setStartTime,
    startTimeFor: startTimeFor,
    allActiveDays: allActiveDays,
    jobByRef: jobByRef,
    // v1.582: read-only copy of a saved job with the ticks from the progress
    // store applied (what the calendar cards count) — for the worksheet's
    // job line and the home page's Continue card.
    jobSnapshot: function (ref) { return withStoredProgress(jobByRef(ref)); },
    progressOf: progressOf,
    activeKey: activeKey,
    setActiveJob: setActiveJob,
    createJob: createJob,
    deleteJob: deleteJob,
    BIN_DAYS: BIN_DAYS,
    binJob: binJob,
    binnedJobs: binnedJobs,
    restoreJob: restoreJob,
    purgeBin: purgeBin,
    purgeBinEntry: purgeBinEntry,   // v1.642
    migrateBin: migrateBin,         // v1.642
    collectJobData: collectJobData, // v1.642 (tests / checks)
    jobKey: jobKey,
    updateDevice: updateDevice,
    markDone: markDone,
    needsReissue: needsReissue,
    noteWorksheetState: noteWorksheetState,
    changeSheet: changeSheet,           // v1.631
    reissueFor: reissueFor,
    isCertLocked: isCertLocked,        // v1.638
    certLockFor: certLockFor,          // v1.638
    reopenUnit: reopenUnit,            // v1.638
    voidUnit: voidUnit,                // v1.643
    voidTarget: voidTarget,            // v1.651
    isVoidClosed: isVoidClosed,
    calibrateAgain: calibrateAgain,
    hasReadings: hasReadings,
    clearReadings: clearReadings,
    arrivedFromList: arrivedFromList,
    progress: progress,
    isStarted: isStarted,
    progressFor: progressFor,
    recordProgress: recordProgress,
    setNotRequired: setNotRequired,
    undoDuplicate: undoDuplicate,
    splitDuplicate: splitDuplicate,
    addDevice: addDevice,
    // v1.616: job sheet list / pick units
    sheetPool: sheetPool,
    poolCounts: function (ref) {
      var js = ref ? (jobKey((current() || {}).callNumber) === jobKey(ref) ? current() : jobByRef(ref)) : current();
      return poolCounts(js);
    },
    addFromSheet: addFromSheet,
    withJobRef: withJob,
    canRemove: canRemove,
    doubtfulSerial: doubtfulSerial,
    editDevice: editDevice,
    fixesFor: fixesFor,
    removeDevice: removeDevice,
    extrasFor: extrasFor,
    clearProgress: clearProgress,
    reconcileFromCertificates: reconcileFromCertificates,
    applyProgressToCurrent: applyProgressToCurrent,
    // routing
    suggestSheet: suggestSheet,
    learnRoute: learnRoute,
    moveCurrentToToday: moveCurrentToToday,
    forgetRoutes: forgetRoutes,
    routes: routes,
    routeCount: routeCount,
    exportRoutes: exportRoutes,
    suggestFromRules: suggestFromRules,
    normalisedModel: normalisedModel,
    modelKey: modelKey,
    // handoff
    handoff: handoff,
    handoffUnit: handoffUnit,
    setLink: setLink,
    newUid: newUid,
    link: link,
    syncFromWorksheet: syncFromWorksheet,
    takeHandoff: takeHandoff,
    resumeFromLink: resumeFromLink,
    onChange: onChange,
    ddmmyyyyToIso: ddmmyyyyToIso
  };
  // v1.642: old bin entries take their work with them (once; safe to repeat).
  try {
    var mig = migrateBin();
    if (mig && (mig.moved || mig.shared || mig.older)) console.info('LabCal bin migration:', JSON.stringify(mig));
  } catch (e) { console.warn('LabCal bin migration not done:', e); }
})(typeof window !== 'undefined' ? window : this);
