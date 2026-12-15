using Microsoft.EntityFrameworkCore.Infrastructure;
using Microsoft.EntityFrameworkCore.Migrations;

namespace Nivra.Api.Infrastructure.Migrations;

[DbContext(typeof(NivraDbContext))]
[Migration("20261214010000_AccountMessageReads")]
public sealed class AccountMessageReadsMigration : Migration
{
    protected override void Up(MigrationBuilder migrationBuilder)
    {
        migrationBuilder.AddColumn<DateTimeOffset>(
            name: "account_read_at", schema: "public", table: "message_receipts",
            type: "timestamp with time zone", nullable: true);
    }

    protected override void Down(MigrationBuilder migrationBuilder)
    {
        migrationBuilder.DropColumn(name: "account_read_at", schema: "public", table: "message_receipts");
    }
}
