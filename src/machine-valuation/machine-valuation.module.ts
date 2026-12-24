import { Module } from "@nestjs/common";
import { MachineValuationController } from "./machine-valuation.controller";
import { MachineValuationService } from "./machine-valuation.service";
import { FileParserService } from "./file-parser.service";
import { DigitalOceanSpacesService } from "./digitalocean-spaces.service";
import { MvRealtimeService } from "./mv-realtime.service";
import { WordTemplateMergeService } from "./word-template-merge.service";
import { PptxTemplateMergeService } from "./pptx-template-merge.service";
import { DataExtractionService } from "./data-extraction.service";
import { DataExtractionHistoryService } from "./data-extraction-history.service";
import { AttachmentUploadService } from "./attachment-upload.service";
import { AssetMediaRealtimeService } from "./asset-media-realtime";
import { NameplateOcrService } from "./nameplate-ocr.service";
import { AssetVoiceTranscriptionService } from "./asset-voice-transcription.service";
import { ValuationSettingsService } from "./valuation-settings.service";
import { ValuationTypeSuggestService } from "./valuation-type-suggest.service";
import { TaqeemController } from "./taqeem/taqeem.controller";
import { TaqeemService } from "./taqeem/taqeem.service";
import { TaqeemReportPdfUploadsService } from "./taqeem/taqeem-report-pdf-uploads.service";

@Module({
  controllers: [MachineValuationController, TaqeemController],
  providers: [
    MachineValuationService,
    AttachmentUploadService,
    AssetMediaRealtimeService,
    FileParserService,
    DigitalOceanSpacesService,
    MvRealtimeService,
    WordTemplateMergeService,
    PptxTemplateMergeService,
    DataExtractionService,
    DataExtractionHistoryService,
    NameplateOcrService,
    AssetVoiceTranscriptionService,
    ValuationSettingsService,
    ValuationTypeSuggestService,
    TaqeemService,
    TaqeemReportPdfUploadsService,
  ],
})
export class MachineValuationModule {}
