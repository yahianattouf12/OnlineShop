using Microsoft.EntityFrameworkCore;

namespace Shop.Api.Common.Data;

/// <summary>
/// Applies a module's pending migrations when the app starts, so a fresh database works without
/// running "dotnet ef database update" by hand. Each module registers one for its own DbContext.
/// Hosted services start one after another in the order they were registered, and before the
/// server accepts requests, so anything registered after this (e.g. AdminSeeder) sees the tables.
/// Turn it off with Database:MigrateOnStartup = false.
/// </summary>
/// <remarks>
/// Requirement 5: the API runs as 3 copies that start at the same moment, and every copy runs this.
/// EF Core's own migration lock for PostgreSQL ("LOCK TABLE ... IN ACCESS EXCLUSIVE MODE") lasts only one
/// transaction, and every migration is its own transaction. Between two migrations the lock is free, so another copy
/// can read an out-of-date list of missing migrations and run the same one again: "42P07: relation already exists",
/// and that copy crashes (Docker restarts it). It is rare (a few milliseconds), but it happened.
/// Fix: a PostgreSQL advisory lock (a lock on a number, held by one connection until it lets go) around the whole
/// check-and-migrate. One copy applies everything; the others wait, then find nothing left to do.
/// If the copy holding it dies, PostgreSQL drops its connection and the lock with it: nobody waits forever.
/// </remarks>
public class DatabaseMigrator<TContext> : IHostedService where TContext : DbContext
{
    // Any number, the same in every copy. One lock for all modules: they share one database.
    private const long MigrationLockKey = 5_150_001;

    private readonly IServiceProvider _services;
    private readonly IConfiguration _configuration;
    private readonly ILogger<DatabaseMigrator<TContext>> _logger;

    public DatabaseMigrator(IServiceProvider services, IConfiguration configuration, ILogger<DatabaseMigrator<TContext>> logger)
    {
        _services = services;
        _configuration = configuration;
        _logger = logger;
    }

    public async Task StartAsync(CancellationToken ct)
    {
        if (!_configuration.GetValue("Database:MigrateOnStartup", true))
            return;

        // The DbContext is scoped (one per request), so make a scope for it.
        await using var scope = _services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<TContext>();

        // Nothing missing (every normal restart): no lock needed.
        if (!(await db.Database.GetPendingMigrationsAsync(ct)).Any())
            return;

        // The lock belongs to a connection, so keep ONE connection open for the lock, the check and the migrations.
        // Waiting for the lock counts as a command: give it time for another copy to finish a long migration.
        db.Database.SetCommandTimeout(TimeSpan.FromMinutes(5));
        await db.Database.OpenConnectionAsync(ct);
        try
        {
            await db.Database.ExecuteSqlAsync($"SELECT pg_advisory_lock({MigrationLockKey})", ct);
            try
            {
                // Ask again: the copy that held the lock before us may have applied them already.
                var pending = (await db.Database.GetPendingMigrationsAsync(ct)).ToList();
                if (pending.Count == 0)
                {
                    _logger.LogInformation("Migrations for {Context} were already applied by another copy", typeof(TContext).Name);
                    return;
                }

                _logger.LogInformation("Applying {Count} migration(s) for {Context}: {Migrations}",
                    pending.Count, typeof(TContext).Name, string.Join(", ", pending));
                await db.Database.MigrateAsync(ct);
            }
            finally
            {
                // CancellationToken.None: let go of the lock even if the start is being cancelled.
                await db.Database.ExecuteSqlAsync($"SELECT pg_advisory_unlock({MigrationLockKey})", CancellationToken.None);
            }
        }
        finally
        {
            await db.Database.CloseConnectionAsync();
        }
    }

    public Task StopAsync(CancellationToken ct) => Task.CompletedTask;
}
