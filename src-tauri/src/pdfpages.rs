//! Renders PDF pages to PNG with the PDF engine built into Windows
//! (Windows.Data.Pdf), for AI engines that only accept images.

/// More pages than this are refused rather than silently cut.
#[cfg(windows)]
pub const MAX_PAGES: u32 = 40;
#[cfg(windows)]
const FAILED: &str = "無法把 PDF 轉成圖片（可能有密碼保護或檔案損壞）。";

/// Every page of `pdf` as a PNG `width` pixels wide, in order.
#[cfg(windows)]
pub fn render_pages(pdf: &[u8], width: u32) -> Result<Vec<Vec<u8>>, String> {
    use windows::{
        Data::Pdf::{PdfDocument, PdfPageRenderOptions},
        Storage::Streams::{DataReader, DataWriter, InMemoryRandomAccessStream},
        Win32::System::WinRT::{RoInitialize, RO_INIT_MULTITHREADED},
    };
    if !pdf.starts_with(b"%PDF-") {
        return Err("只能轉換 PDF。".into());
    }
    // Worker threads have no apartment yet; an existing one is fine too.
    let _ = unsafe { RoInitialize(RO_INIT_MULTITHREADED) };
    let open = || -> windows::core::Result<PdfDocument> {
        let input = InMemoryRandomAccessStream::new()?;
        let writer = DataWriter::CreateDataWriter(&input)?;
        writer.WriteBytes(pdf)?;
        writer.StoreAsync()?.join()?;
        writer.FlushAsync()?.join()?;
        writer.DetachStream()?;
        input.Seek(0)?;
        PdfDocument::LoadFromStreamAsync(&input)?.join()
    };
    let doc = open().map_err(|_| FAILED.to_owned())?;
    let count = doc.PageCount().map_err(|_| FAILED.to_owned())?;
    if count == 0 {
        return Err(FAILED.into());
    }
    if count > MAX_PAGES {
        return Err(format!(
            "這份 PDF 有 {count} 頁，超過 {MAX_PAGES} 頁的上限。請先拆成較小的檔案。"
        ));
    }
    let render = |index: u32| -> windows::core::Result<Vec<u8>> {
        let page = doc.GetPage(index)?;
        let output = InMemoryRandomAccessStream::new()?;
        let options = PdfPageRenderOptions::new()?;
        options.SetDestinationWidth(width)?; // in DIPs (scaled by display DPI); height follows the page; PNG
        page.RenderWithOptionsToStreamAsync(&output, &options)?
            .join()?;
        let len = u32::try_from(output.Size()?).unwrap_or(u32::MAX);
        let reader = DataReader::CreateDataReader(&output.GetInputStreamAt(0)?)?;
        reader.LoadAsync(len)?.join()?;
        let mut bytes = vec![0u8; len as usize];
        reader.ReadBytes(&mut bytes)?;
        Ok(bytes)
    };
    (0..count)
        .map(|i| render(i).map_err(|_| FAILED.to_owned()))
        .collect()
}

#[cfg(not(windows))]
pub fn render_pages(_pdf: &[u8], _width: u32) -> Result<Vec<Vec<u8>>, String> {
    Err("這個作業系統不支援把 PDF 轉成圖片。".into())
}

#[cfg(test)]
pub(crate) fn sample_pdf(lines: &[&str]) -> Vec<u8> {
    let mut content = String::from("BT /F1 18 Tf 72 720 Td");
    for (i, l) in lines.iter().enumerate() {
        if i > 0 {
            content.push_str(" 0 -30 Td");
        }
        content.push_str(&format!(" ({l}) Tj"));
    }
    content.push_str(" ET");
    let objects = [
        "<< /Type /Catalog /Pages 2 0 R >>".to_owned(),
        "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_owned(),
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>".to_owned(),
        format!("<< /Length {} >>\nstream\n{content}\nendstream", content.len()),
        "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>".to_owned(),
    ];
    let mut out = b"%PDF-1.4\n".to_vec();
    let mut offsets = Vec::new();
    for (i, o) in objects.iter().enumerate() {
        offsets.push(out.len());
        out.extend(format!("{} 0 obj\n{o}\nendobj\n", i + 1).bytes());
    }
    let xref = out.len();
    out.extend(format!("xref\n0 {}\n0000000000 65535 f \n", objects.len() + 1).bytes());
    for o in offsets {
        out.extend(format!("{o:010} 00000 n \n").bytes());
    }
    out.extend(
        format!(
            "trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n",
            objects.len() + 1
        )
        .bytes(),
    );
    out
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    #[test]
    fn renders_each_page_to_png() {
        let pages = render_pages(&sample_pdf(&["POLICYBOOK 4729"]), 600).unwrap();
        assert_eq!(pages.len(), 1);
        assert!(pages[0].starts_with(b"\x89PNG\r\n\x1a\n"));
        let img = image::load_from_memory(&pages[0]).unwrap();
        // Windows scales the width by the display's DPI setting (e.g. 600 → 840 at 140%).
        assert!(img.width() >= 600);
        assert!(
            img.height() * 100 / img.width() == 129,
            "letter page shape kept"
        );
        assert!(render_pages(b"%PDF-broken", 600).is_err());
        assert!(render_pages(b"not a pdf", 600).is_err());
    }
}
