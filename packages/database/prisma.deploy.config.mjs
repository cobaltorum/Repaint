// The Prisma settings the bot's image applies migrations with before it starts. Plain JavaScript
// with no imports, since the image has the Prisma CLI but not this package's sources.
export default {
	schema: "prisma/schema.prisma",
	migrations: { path: "prisma/migrations" },
	datasource: { url: process.env.DATABASE_URL }
};
