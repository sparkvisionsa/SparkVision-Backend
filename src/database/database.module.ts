import { Module } from "@nestjs/common";
import { MongooseModule } from "@nestjs/mongoose";
import { applyMongoDnsFromEnv } from "@/server/mongodb";
import { skipStartupMaintenance } from "@/server/startup-maintenance";

@Module({
  imports: [
    MongooseModule.forRootAsync({
      useFactory: () => {
        applyMongoDnsFromEnv();
        const uri = process.env.MONGO_URL_SCRAPPING;
        const dbName = process.env.MONGO_DBNAME_SCRAPPING;
        if (!uri) {
          throw new Error("Missing MONGO_URL_SCRAPPING environment variable.");
        }
        if (!dbName) {
          throw new Error("Missing MONGO_DBNAME_SCRAPPING environment variable.");
        }
        return {
          uri,
          dbName,
          serverSelectionTimeoutMS: 30_000,
          // ‎MV_SKIP_STARTUP_MAINTENANCE=1‎: لا ينشئ mongoose مجموعات ولا فهارس من المخططات (العملاء، القوالب).
          ...(skipStartupMaintenance() ? { autoIndex: false, autoCreate: false } : {}),
        };
      },
    }),
  ],
})
export class DatabaseModule {}
