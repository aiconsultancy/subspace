import Foundation

extension IrcSaslCredentials: CustomStringConvertible,
    CustomDebugStringConvertible,
    CustomReflectable
{
    public var description: String {
        "IrcSaslCredentials(username: \(String(reflecting: username)), password: \"***\")"
    }

    public var debugDescription: String {
        description
    }

    public var customMirror: Mirror {
        Mirror(
            self,
            children: [
                ("username", username),
                ("password", "***"),
            ],
            displayStyle: .struct
        )
    }
}
